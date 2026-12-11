import { applicationMessage } from "@mediarr/contracts/api-messages";
import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  IdentityRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  resolveVideoSlot,
} from "@mediarr/domain";
import { containExistingPath, lstatSourceIdentity } from "@mediarr/storage";
import { radarrLibraryBindings } from "./radarrLibraryBindings.js";

/**
 * Partial takeover domains. Movie/Series exist since v1; Music, Book and Audiobook units (and
 * multi-season packs) exist only under scope version 3 (2026-10-29 owner decisions). Older binaries
 * fail closed on a v3 scope because they only accept versions 1 and 2.
 */
export type MigrationScopeDomain = "movie" | "series" | "music" | "book" | "audiobook";
const V3_DOMAINS: readonly MigrationScopeDomain[] = ["music", "book", "audiobook"];
export interface MigrationNewMovieInput {
  tmdbId: number;
  title: string;
  year: number;
  qualityProfileId: string;
  representationProfileId: string;
}
export interface MigrationNewMoviePin extends MigrationNewMovieInput {
  qualityProfileUpdatedAt: string;
  representationProfileUpdatedAt: string;
}
export interface MigrationScopeInput {
  version?: 1 | 2 | 3 | undefined;
  domain: MigrationScopeDomain;
  rootFolderIds: string[];
  selections?: { resourceRef: string; slotKey: string }[] | undefined;
  newMovie?: MigrationNewMovieInput | undefined;
}
interface RootPin {
  id: string;
  path: string;
  realPath: string;
  deviceId: string;
  inode: string;
}
/** Construct on the server at preview and persist as immutable takeover evidence, never from a request. */
export interface MigrationScope extends MigrationScopeInput {
  version: 1 | 2 | 3;
  roots: RootPin[];
  resourcePins?: MigrationScopeResource[];
  newMovie?: MigrationNewMoviePin | undefined;
}
export interface MigrationScopeResource {
  resourceRef: string;
  domain: MigrationScopeDomain;
  profileId: string;
  slotKey: string;
  rootFolderId: string;
  rootPath: string;
  rootRealPath: string;
  rootOverrideRevision?: number;
  primaryRootOverrideRevision?: number;
  /**
   * Season packs only (2026-10-26 owner decision): the monitored episodes the reviewed pack covers,
   * sorted. Any change after review (an episode added or unmonitored) requires a new review.
   */
  episodeRefs?: string[];
  /** Multi-season packs only (v3): the contiguous reviewed season numbers, ascending. */
  seasonNumbers?: number[];
  /** Music renditions only (v3): the album/edition the representation belongs to. */
  albumId?: string;
  editionId?: string;
  /** Music renditions only (v3): the edition's monitored tracks (`track:<id>`), sorted. */
  trackRefs?: string[];
  /** Book editions only (v3): the intended format (also the canonical slot key). */
  format?: string;
}
export interface MigrationScopeCaptureOptions {
  /**
   * Configured roots for Book/Audiobook scopes and the single new-film intake scope.
   */
  configuredLibraryRoots?: Partial<Record<"movie" | "book" | "audiobook", string>> | undefined;
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SEASON_REF = /^season:([0-9a-f-]{36}):(\d{1,4})$/i;
const SEASONS_REF = /^seasons:([0-9a-f-]{36}):(\d{1,4})-(\d{1,4})$/i;
const MUSIC_REF = /^music-rendition:([0-9a-f-]{36})$/i;
const BOOK_REF = /^book-edition:([0-9a-f-]{36})$/i;
const AUDIOBOOK_REF = /^audiobook-edition:([0-9a-f-]{36})$/i;
const V3_REF = [SEASONS_REF, MUSIC_REF, BOOK_REF, AUDIOBOOK_REF];
const BOOK_FORMATS = ["epub", "pdf", "azw3", "mobi"];
/** The canonical slot of an Audiobook edition unit (audiobooks have no representation profile). */
export const AUDIOBOOK_SLOT = "audiobook";
const MAX_PACK_EPISODES = 200;
/** Shared with download adoption: a multi-season pack spans at most 50 seasons. */
export const MAX_PACK_SEASONS = 50;

/**
 * Canonical season/multi-season pack ref (lower-cased series uuid, season numbers without leading
 * zeros). Download adoption stores the same form, so both parsers compare equal refs. Any other
 * ref is returned unchanged.
 */
export function canonicalPackRef(resourceRef: string): string {
  const season = SEASON_REF.exec(resourceRef);
  if (season) return `season:${season[1]!.toLowerCase()}:${Number(season[2])}`;
  const seasons = SEASONS_REF.exec(resourceRef);
  if (seasons)
    return `seasons:${seasons[1]!.toLowerCase()}:${Number(seasons[2])}-${Number(seasons[3])}`;
  return resourceRef;
}
const MAX_EDITION_TRACKS = 500;
function deny(reason: string): never {
  throw new AppError(
    ErrorCode.EFFECT_DENIED,
    applicationMessage("apiMessage.partial_takeover_scope_denied_2b4caa3940", {
      apiValue0: `${reason}`,
    }),
    503
  );
}

async function readRoot(
  db: Db,
  id: string,
  domain: MigrationScopeInput["domain"]
): Promise<RootPin> {
  const row = await new RootFolderRepository(db).get(id);
  if (!row || row.domain !== domain || !path.isAbsolute(row.path))
    deny("root is missing, relative or belongs to another domain");
  try {
    const canonical = await realpath(row.path);
    const identity = await lstatSourceIdentity(canonical);
    if (identity.type !== "dir") deny("registered root is not a mounted directory");
    return {
      id,
      path: path.resolve(row.path),
      realPath: canonical,
      deviceId: identity.deviceId,
      inode: identity.inode,
    };
  } catch {
    return deny("registered root is unavailable");
  }
}

async function captureRoots(
  db: Db,
  domain: MigrationScopeDomain,
  rootFolderIds: string[],
  options: MigrationScopeCaptureOptions
): Promise<{ ids: string[]; roots: RootPin[] }> {
  const ids = [...new Set(rootFolderIds)].sort();
  const roots = await Promise.all(ids.map((id) => readRoot(db, id, domain)));
  if (domain === "book" || domain === "audiobook") {
    // 2026-10-29 owner decision 2: exactly the registered root that IS the configured library
    const configured = options.configuredLibraryRoots?.[domain];
    if (roots.length !== 1) deny("Book/Audiobook scopes select exactly one registered root");
    let configuredReal: string | null = null;
    try {
      configuredReal =
        configured && path.isAbsolute(configured) ? await realpath(configured) : null;
    } catch {
      configuredReal = null;
    }
    if (!configuredReal || configuredReal !== roots[0]!.realPath)
      deny("the registered root is not the configured library root");
  }
  return { ids, roots };
}

/**
 * Candidate discovery only: mounted, verified roots and no selections. A v3 discovery scope has an
 * empty selection list, so it resolves nothing by itself and grants no authority.
 */
export async function captureMigrationDiscoveryScope(
  db: Db,
  domain: MigrationScopeDomain,
  rootFolderIds: string[],
  options: MigrationScopeCaptureOptions = {}
): Promise<MigrationScope> {
  if (!V3_DOMAINS.includes(domain))
    return captureMigrationScope(db, { domain, rootFolderIds }, options);
  if (
    !Array.isArray(rootFolderIds) ||
    rootFolderIds.length === 0 ||
    rootFolderIds.length > 30 ||
    rootFolderIds.some((id) => typeof id !== "string" || !id)
  )
    deny("invalid domain/root selection");
  const { ids, roots } = await captureRoots(db, domain, rootFolderIds, options);
  return { version: 3, domain, rootFolderIds: ids, roots, selections: [], resourcePins: [] };
}

async function captureNewMovie(
  db: Db,
  input: MigrationScopeInput,
  roots: RootPin[],
  options: MigrationScopeCaptureOptions
): Promise<MigrationNewMoviePin> {
  const movie = input.newMovie;
  if (
    !movie ||
    input.version !== 2 ||
    input.domain !== "movie" ||
    input.rootFolderIds.length !== 1 ||
    (input.selections !== undefined &&
      (!Array.isArray(input.selections) || input.selections.length !== 0))
  )
    deny("review a new movie in an otherwise empty version 2 movie scope with one root");

  const { tmdbId, title, year, qualityProfileId, representationProfileId } = movie;
  if (
    !Number.isSafeInteger(tmdbId) ||
    tmdbId < 1 ||
    !Number.isInteger(year) ||
    year < 1000 ||
    year > 9999 ||
    typeof title !== "string" ||
    title.length === 0 ||
    Buffer.byteLength(title) > 240 ||
    title !== title.trim() ||
    title !== title.normalize("NFC") ||
    title.endsWith(".") ||
    /[\\/<>:"|?*\p{Cc}\p{Cf}]/u.test(title) ||
    typeof qualityProfileId !== "string" ||
    !UUID.test(qualityProfileId) ||
    typeof representationProfileId !== "string" ||
    !UUID.test(representationProfileId)
  )
    deny("invalid new movie identity, title, year or profile selection");

  const root = roots[0];
  const configured = options.configuredLibraryRoots?.movie;
  if (!root || !configured || root.path !== configured || root.realPath !== configured)
    deny("new movies require the canonical configured movie library root");

  if ((await new IdentityRepository(db).findByExternalAlias("tmdb", "movie", String(tmdbId))).length)
    deny("the new movie TMDB identity already exists");

  const { directory, bindings } = await radarrLibraryBindings(db, root.path);
  if (directory?.id !== root.id || bindings.get(qualityProfileId) !== representationProfileId)
    deny("new movies require a unique required default-slot setup and quality at the reviewed root");

  const setup = await new RepresentationProfileRepository(db).get(representationProfileId);
  const quality = await db
    .selectFrom("quality_profiles")
    .select("updated_at")
    .where("id", "=", qualityProfileId)
    .executeTakeFirst();
  if (!setup || !quality) deny("the reviewed movie profiles are unavailable");
  return {
    tmdbId,
    title,
    year,
    qualityProfileId,
    representationProfileId,
    qualityProfileUpdatedAt: quality.updated_at,
    representationProfileUpdatedAt: setup.updatedAt,
  };
}

export async function captureMigrationScope(
  db: Db,
  input: MigrationScopeInput,
  options: MigrationScopeCaptureOptions = {}
): Promise<MigrationScope> {
  if (
    !input ||
    !["movie", "series", ...V3_DOMAINS].includes(input.domain) ||
    !Array.isArray(input.rootFolderIds) ||
    input.rootFolderIds.length === 0 ||
    input.rootFolderIds.length > 30 ||
    input.rootFolderIds.some((id) => typeof id !== "string" || !id)
  )
    deny("invalid domain/root selection");
  if (V3_DOMAINS.includes(input.domain) && input.version !== 3)
    deny("Music, Book and Audiobook scopes require scope version 3");
  const { ids, roots } = await captureRoots(db, input.domain, input.rootFolderIds, options);
  const base: MigrationScope = { version: 1, domain: input.domain, rootFolderIds: ids, roots };
  if (input.newMovie !== undefined) {
    const newMovie = await captureNewMovie(db, input, roots, options);
    return { ...base, version: 2, selections: [], resourcePins: [], newMovie };
  }
  if (input.version !== 2 && input.version !== 3) {
    if ((input.version !== undefined && input.version !== 1) || input.selections !== undefined)
      deny("item selections require scope version 2");
    return base;
  }
  const reviewing: MigrationScope = { ...base, version: input.version };
  if (
    !Array.isArray(input.selections) ||
    input.selections.length === 0 ||
    input.selections.length > 100
  )
    deny("select between 1 and 100 exact item/representation pairs");
  let packEpisodes = 0;
  const resourcePins: MigrationScopeResource[] = [];
  for (const selection of input.selections) {
    if (
      !selection ||
      typeof selection.resourceRef !== "string" ||
      typeof selection.slotKey !== "string" ||
      !selection.slotKey
    )
      deny("invalid item/representation selection");
    const resolved = await resolveScoped(
      db,
      reviewing,
      selection.resourceRef,
      selection.slotKey,
      true
    );
    packEpisodes += resolved.episodeRefs?.length ?? 0;
    // the cap is shared across every season and multi-season pack in one review
    if (packEpisodes > MAX_PACK_EPISODES)
      deny(`season packs may cover at most ${MAX_PACK_EPISODES} episodes per review`);
    if (resolved.slotKey !== selection.slotKey)
      deny("select the canonical slot key, not a client tag");
    if (
      !resourcePins.some(
        (pin) => pin.resourceRef === resolved.resourceRef && pin.slotKey === resolved.slotKey
      )
    )
      resourcePins.push(resolved);
  }
  if (input.version === 3) {
    // overlapping packs would make the publishing pack of an episode ambiguous
    // an exact episode selection overlaps a pack that covers the same episode, too
    const covered = new Set<string>();
    for (const pin of resourcePins)
      for (const ref of pin.episodeRefs ??
        (pin.resourceRef.startsWith("episode:") ? [pin.resourceRef] : [])) {
        if (covered.has(`${pin.slotKey}|${ref}`))
          deny("selected packs overlap; review each episode in exactly one pack");
        covered.add(`${pin.slotKey}|${ref}`);
      }
  }
  resourcePins.sort((a, b) =>
    `${a.resourceRef}:${a.slotKey}`.localeCompare(`${b.resourceRef}:${b.slotKey}`)
  );
  return {
    ...base,
    version: input.version,
    selections: resourcePins.map(({ resourceRef, slotKey }) => ({ resourceRef, slotKey })),
    resourcePins,
  };
}

async function checkedRoot(db: Db, scope: MigrationScope, id: string): Promise<RootPin> {
  if (![1, 2, 3].includes(scope.version) || !scope.rootFolderIds.includes(id))
    deny("destination root is outside the reviewed scope");
  const pins = scope.roots.filter((root) => root.id === id);
  if (pins.length !== 1) deny("root evidence is absent or ambiguous");
  const current = await readRoot(db, id, scope.domain);
  const pin = pins[0]!;
  if (
    current.path !== pin.path ||
    current.realPath !== pin.realPath ||
    current.deviceId !== pin.deviceId ||
    current.inode !== pin.inode
  )
    deny("root changed or was remounted after review");
  return current;
}

/**
 * Resolves only canonical movie/episode identities and, under a reviewed v2 scope, season packs. A
 * supplied domain or root is never consulted.
 */
export async function resolveMigrationScopeResource(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  slotIdentity?: string | null
): Promise<MigrationScopeResource> {
  return resolveScoped(db, scope, resourceRef, slotIdentity, false);
}

/** The reviewed season pack whose covered episodes include `episodeRef`, if any. */
export function packPinFor(
  scope: MigrationScope,
  episodeRef: string,
  slotIdentity?: string | null
): MigrationScopeResource | null {
  if (scope.version !== 2 && scope.version !== 3) return null;
  const pins = (scope.resourcePins ?? []).filter(
    (pin) =>
      pin.episodeRefs?.includes(episodeRef) &&
      (slotIdentity === undefined || slotIdentity === null || pin.slotKey === slotIdentity)
  );
  return pins.length === 1 ? pins[0]! : null;
}

/** Canonical slot for units whose resource fully identifies it; books keep their explicit format. */
function canonicalSlot(resourceRef: string, slotIdentity: string | null | undefined) {
  if (AUDIOBOOK_REF.test(resourceRef) && (slotIdentity === null || slotIdentity === undefined))
    return AUDIOBOOK_SLOT;
  if (BOOK_REF.test(resourceRef) && typeof slotIdentity === "string")
    return slotIdentity.toLowerCase();
  return slotIdentity;
}

/** The single reviewed pin of `resourceRef`; music renditions are addressed by resource alone. */
function reviewedPin(
  scope: MigrationScope,
  resourceRef: string,
  slotKey: string | null | undefined
): MigrationScopeResource | null {
  const pins =
    scope.resourcePins?.filter(
      (pin) =>
        pin.resourceRef === resourceRef &&
        (pin.slotKey === slotKey || (MUSIC_REF.test(resourceRef) && slotKey == null))
    ) ?? [];
  return pins.length === 1 ? pins[0]! : null;
}

/** Every reviewed field of a v3 pin; any drift after review requires a new review. */
const pinShape = (pin: MigrationScopeResource) =>
  JSON.stringify([
    pin.resourceRef,
    pin.domain,
    pin.profileId,
    pin.slotKey,
    pin.rootFolderId,
    pin.rootRealPath,
    pin.episodeRefs ?? null,
    pin.seasonNumbers ?? null,
    pin.albumId ?? null,
    pin.editionId ?? null,
    pin.trackRefs ?? null,
    pin.format ?? null,
    pin.rootOverrideRevision ?? 0,
    pin.primaryRootOverrideRevision ?? 0,
  ]);

async function resolveScoped(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  rawSlot: string | null | undefined,
  capturing: boolean
): Promise<MigrationScopeResource> {
  if (scope.newMovie !== undefined) deny("the reviewed new movie has not been added");
  resourceRef = canonicalPackRef(resourceRef);
  const slotIdentity = canonicalSlot(resourceRef, rawSlot);
  const reviewed = !capturing && (scope.version === 2 || scope.version === 3);
  if (
    reviewed &&
    (!scope.selections?.length ||
      !scope.selections.some(
        (selected) =>
          selected.resourceRef === resourceRef &&
          (selected.slotKey === slotIdentity ||
            (MUSIC_REF.test(resourceRef) && slotIdentity == null))
      ))
  )
    deny("item/representation pair is outside the reviewed selection");
  if (/^(?:book-work|series|album|track):/i.test(resourceRef))
    deny(
      "this resource kind is not a reviewable Partial unit; select an exact edition, episode or pack"
    );
  if (V3_REF.some((pattern) => pattern.test(resourceRef))) {
    // multi-season, Music, Book and Audiobook units exist only in a reviewed v3 scope
    if (scope.version !== 3) deny("this resource kind requires scope version 3");
    const resolved = await resolveV3(db, scope, resourceRef, slotIdentity);
    if (!capturing) {
      const pin = reviewedPin(scope, resourceRef, slotIdentity);
      if (!pin || pinShape(pin) !== pinShape(resolved))
        deny("the reviewed unit's tracks, episodes, profile or destination changed after review");
    }
    return resolved;
  }
  const pack = SEASON_REF.exec(resourceRef);
  if (pack) {
    // a pack is only ever an explicit, reviewed selection
    if (!capturing && scope.version !== 2 && scope.version !== 3)
      deny("season packs require an explicit reviewed selection");
    return resolvePack(
      db,
      scope,
      resourceRef,
      pack[1]!.toLowerCase(),
      [Number(pack[2])],
      slotIdentity,
      reviewed
    );
  }
  const resolved = await resolveItem(db, scope, resourceRef, slotIdentity);
  if (reviewed) {
    const pins =
      scope.resourcePins?.filter(
        (pin) => pin.resourceRef === resourceRef && pin.slotKey === resolved.slotKey
      ) ?? [];
    if (
      pins.length !== 1 ||
      pins[0]!.profileId !== resolved.profileId ||
      pins[0]!.rootFolderId !== resolved.rootFolderId ||
      (pins[0]!.rootOverrideRevision ?? 0) !== (resolved.rootOverrideRevision ?? 0) ||
      (pins[0]!.primaryRootOverrideRevision ?? 0) !== (resolved.primaryRootOverrideRevision ?? 0)
    )
      deny("selected item profile or destination changed after review");
  }
  return resolved;
}

async function resolveV3(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  slotIdentity: string | null | undefined
): Promise<MigrationScopeResource> {
  const seasons = SEASONS_REF.exec(resourceRef);
  if (seasons) {
    const first = Number(seasons[2]);
    const last = Number(seasons[3]);
    if (!(last > first) || last - first + 1 > MAX_PACK_SEASONS)
      deny("a multi-season pack covers a contiguous ascending range of at least two seasons");
    const numbers = Array.from({ length: last - first + 1 }, (_, index) => first + index);
    const resolved = await resolvePack(
      db,
      scope,
      resourceRef,
      seasons[1]!.toLowerCase(),
      numbers,
      slotIdentity,
      false
    );
    return { ...resolved, seasonNumbers: numbers };
  }
  const music = MUSIC_REF.exec(resourceRef);
  if (music) return resolveMusic(db, scope, resourceRef, music[1]!.toLowerCase(), slotIdentity);
  const book = BOOK_REF.exec(resourceRef);
  if (book) return resolveBook(db, scope, resourceRef, book[1]!.toLowerCase(), slotIdentity);
  const audiobook = AUDIOBOOK_REF.exec(resourceRef);
  if (audiobook)
    return resolveAudiobook(db, scope, resourceRef, audiobook[1]!.toLowerCase(), slotIdentity);
  return deny("unknown resource kind or identity");
}

async function resolvePack(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  seriesId: string,
  seasonNumbers: number[],
  slotIdentity: string | null | undefined,
  reviewed: boolean
): Promise<MigrationScopeResource> {
  if (scope.domain !== "series") deny("resource is outside the reviewed domain");
  if (!slotIdentity) deny("a season pack needs an explicit representation slot");
  const seasons = await db
    .selectFrom("seasons")
    .select(["season_number", "monitored"])
    .where("series_identity_id", "=", seriesId)
    .where("season_number", "in", seasonNumbers)
    .execute();
  if (
    seasons.length !== seasonNumbers.length ||
    new Set(seasons.map((row) => row.season_number)).size !== seasonNumbers.length ||
    seasons.some((row) => row.monitored !== 1)
  )
    deny("season is missing, ambiguous or unmonitored");
  const episodes = await db
    .selectFrom("episodes")
    .select(["identity_id", "season_number"])
    .where("series_identity_id", "=", seriesId)
    .where("season_number", "in", seasonNumbers)
    .where("monitored", "=", 1)
    .orderBy("identity_id")
    .limit(MAX_PACK_EPISODES + 1)
    .execute();
  if (episodes.length === 0) deny("the season has no monitored episodes");
  if (seasonNumbers.some((number) => !episodes.some((row) => row.season_number === number)))
    deny("every season of a multi-season pack needs monitored episodes");
  if (episodes.length > MAX_PACK_EPISODES) deny("the season has too many episodes for one review");
  const episodeRefs = episodes.map((row) => `episode:${row.identity_id}`).sort();
  let shared: MigrationScopeResource | null = null;
  for (const ref of episodeRefs) {
    const episode = await resolveItem(db, scope, ref, slotIdentity);
    if (
      shared &&
      (shared.profileId !== episode.profileId ||
        shared.slotKey !== episode.slotKey ||
        shared.rootFolderId !== episode.rootFolderId ||
        (shared.rootOverrideRevision ?? 0) !== (episode.rootOverrideRevision ?? 0) ||
        (shared.primaryRootOverrideRevision ?? 0) !== (episode.primaryRootOverrideRevision ?? 0))
    )
      deny("the pack's episodes disagree on profile, slot or destination");
    shared = episode;
  }
  const resolved: MigrationScopeResource = { ...shared!, resourceRef, episodeRefs };
  if (reviewed) {
    const pins =
      scope.resourcePins?.filter(
        (pin) => pin.resourceRef === resourceRef && pin.slotKey === resolved.slotKey
      ) ?? [];
    const pin = pins[0];
    if (
      pins.length !== 1 ||
      pin!.profileId !== resolved.profileId ||
      pin!.rootFolderId !== resolved.rootFolderId ||
      (pin!.rootOverrideRevision ?? 0) !== (resolved.rootOverrideRevision ?? 0) ||
      (pin!.primaryRootOverrideRevision ?? 0) !== (resolved.primaryRootOverrideRevision ?? 0) ||
      JSON.stringify(pin!.episodeRefs ?? []) !== JSON.stringify(episodeRefs)
    )
      deny("the pack's episodes, profile or destination changed after review");
  }
  return resolved;
}

/**
 * One prepared Music rendition (2026-10-29 owner decision 1): the representation, its edition and
 * album, the exact profile slot and root and every monitored track of the edition.
 */
async function resolveMusic(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  representationId: string,
  slotIdentity: string | null | undefined
): Promise<MigrationScopeResource> {
  if (scope.domain !== "music") deny("resource is outside the reviewed domain");
  const rows = await db
    .selectFrom("music_representations as representation")
    .innerJoin("album_editions as edition", "edition.id", "representation.edition_id")
    .innerJoin("album_groups as album", "album.identity_id", "edition.album_group_identity_id")
    .select([
      "representation.edition_id as edition_id",
      "representation.slot_key as slot_key",
      "representation.profile_id as profile_id",
      "representation.root_folder_id as root_folder_id",
      "representation.status as status",
      "album.identity_id as album_id",
      "album.monitored as monitored",
    ])
    .where("representation.id", "=", representationId)
    .execute();
  if (rows.length !== 1) deny("music representation is missing or ambiguous");
  const row = rows[0]!;
  if (row.monitored !== 1 || row.status !== "prepared")
    deny("album is unmonitored or the representation is not prepared");
  if (slotIdentity != null && slotIdentity !== row.slot_key)
    deny("representation slot is missing or ambiguous");
  const profile = await new RepresentationProfileRepository(db).get(row.profile_id);
  if (!profile || profile.domain !== "music")
    deny("representation profile is missing or has the wrong domain");
  const slots = profile.slots.filter((slot) => slot.key === row.slot_key);
  if (slots.length !== 1) deny("representation slot is missing or ambiguous");
  if (slots[0]!.rootFolderId !== row.root_folder_id)
    deny("realized and current profile roots disagree");
  const tracks = await db
    .selectFrom("tracks")
    .select("id")
    .where("album_edition_id", "=", row.edition_id)
    .where("monitored", "=", 1)
    .orderBy("id")
    .limit(MAX_EDITION_TRACKS + 1)
    .execute();
  if (tracks.length === 0) deny("the edition has no monitored tracks");
  if (tracks.length > MAX_EDITION_TRACKS) deny("the edition has too many tracks for one review");
  const root = await checkedRoot(db, scope, row.root_folder_id);
  return {
    resourceRef,
    domain: "music",
    profileId: profile.id,
    slotKey: row.slot_key,
    rootFolderId: root.id,
    rootPath: root.path,
    rootRealPath: root.realPath,
    albumId: row.album_id,
    editionId: row.edition_id,
    trackRefs: tracks.map((track) => `track:${track.id}`).sort(),
  };
}

/** Book/Audiobook scopes carry exactly one root: the configured library root (decision 2). */
async function singleRoot(db: Db, scope: MigrationScope): Promise<RootPin> {
  if (scope.rootFolderIds.length !== 1)
    deny("Book/Audiobook scopes select exactly one registered root");
  return checkedRoot(db, scope, scope.rootFolderIds[0]!);
}

/** One monitored ebook edition in one intended format; book works are never a Partial unit. */
async function resolveBook(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  editionId: string,
  slotIdentity: string | null | undefined
): Promise<MigrationScopeResource> {
  if (scope.domain !== "book") deny("resource is outside the reviewed domain");
  const format = slotIdentity?.toLowerCase();
  if (!format || !BOOK_FORMATS.includes(format)) deny("select an explicit intended book format");
  const edition = await db
    .selectFrom("book_editions")
    .innerJoin("works", "works.identity_id", "book_editions.work_identity_id")
    .select([
      "book_editions.monitored as monitored",
      "book_editions.kind as kind",
      "works.monitored as work_monitored",
    ])
    .where("book_editions.id", "=", editionId)
    .executeTakeFirst();
  if (
    !edition ||
    edition.kind !== "ebook" ||
    edition.monitored !== 1 ||
    edition.work_monitored !== 1
  )
    deny("book edition is absent, unmonitored or not an ebook");
  const root = await singleRoot(db, scope);
  return {
    resourceRef,
    domain: "book",
    profileId: `book-format:${format}`,
    slotKey: format,
    rootFolderId: root.id,
    rootPath: root.path,
    rootRealPath: root.realPath,
    editionId,
    format,
  };
}

/** One monitored audiobook edition; representation wishes are never part of the unit. */
async function resolveAudiobook(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  editionId: string,
  slotIdentity: string | null | undefined
): Promise<MigrationScopeResource> {
  if (scope.domain !== "audiobook") deny("resource is outside the reviewed domain");
  if (slotIdentity !== AUDIOBOOK_SLOT) deny("representation slot is missing or ambiguous");
  const edition = await db
    .selectFrom("audiobook_editions")
    .select(["monitored", "quality_profile_id"])
    .where("identity_id", "=", editionId)
    .executeTakeFirst();
  if (!edition || edition.monitored !== 1) deny("audiobook edition is absent or unmonitored");
  const root = await singleRoot(db, scope);
  return {
    resourceRef,
    domain: "audiobook",
    profileId: edition.quality_profile_id ?? "audiobook-default",
    slotKey: AUDIOBOOK_SLOT,
    rootFolderId: root.id,
    rootPath: root.path,
    rootRealPath: root.realPath,
    editionId,
  };
}

/** One movie or episode: identity, monitoring, profile, slot and root, without selection checks. */
async function resolveItem(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  slotIdentity: string | null | undefined
): Promise<MigrationScopeResource> {
  const match = /^(movie|episode):([^:]+)$/.exec(resourceRef);
  if (!match) deny("unknown resource kind or identity");
  const kind = match[1]!;
  const id = match[2]!;
  const domain = kind === "movie" ? "movie" : "series";
  if (scope.domain !== domain) deny("resource is outside the reviewed domain");
  let itemId = id;
  if (kind === "episode") {
    const episode = await db
      .selectFrom("episodes")
      .select(["series_identity_id", "season_number", "monitored"])
      .where("identity_id", "=", id)
      .executeTakeFirst();
    if (!episode || episode.monitored !== 1) deny("episode is absent or unmonitored");
    const seasons = await db
      .selectFrom("seasons")
      .select("monitored")
      .where("series_identity_id", "=", episode.series_identity_id)
      .where("season_number", "=", episode.season_number)
      .execute();
    if (seasons.length !== 1 || seasons[0]!.monitored !== 1)
      deny("season is missing, ambiguous or unmonitored");
    itemId = episode.series_identity_id;
  }
  const item = await db
    .selectFrom(domain === "movie" ? "movies" : "series")
    .select(["representation_profile_id", "monitored"])
    .where("identity_id", "=", itemId)
    .executeTakeFirst();
  if (!item || item.monitored !== 1) deny("item is absent or unmonitored");
  const profiles = new RepresentationProfileRepository(db);
  // Do not silently fall back when an explicitly assigned profile disappeared.
  const profile = item.representation_profile_id
    ? await profiles.get(item.representation_profile_id)
    : await profiles.defaultFor(domain);
  if (!profile || profile.domain !== domain)
    deny("representation profile is missing or has the wrong domain");
  const slots = slotIdentity
    ? profile.slots.filter((slot) => slot.key === slotIdentity || slot.clientTag === slotIdentity)
    : profile.slots;
  if (slots.length !== 1) deny("representation slot is missing or ambiguous");
  const effective = await resolveVideoSlot(db, { domain, id: itemId }, profile, slots[0]!.key);
  const slot = effective.slot;
  const realized =
    kind === "movie"
      ? await db
          .selectFrom("movie_representations")
          .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
          .select(["movie_representations.monitored", "movie_representations.root_folder_id"])
          .where("movie_editions.movie_identity_id", "=", id)
          .where("movie_representations.slot_key", "=", slot.key)
          .execute()
      : await db
          .selectFrom("episode_representations")
          .select(["monitored", "root_folder_id"])
          .where("episode_identity_id", "=", id)
          .where("slot_key", "=", slot.key)
          .execute();
  if (
    realized.length > 1 ||
    realized.some((rep) => rep.monitored !== 1) ||
    (realized.length === 0 && !slot.required)
  )
    deny("representation is ambiguous or unmonitored");
  // Explicit roots keep Partial deterministic; legacy domain-default root fallback needs review.
  if (!effective.roots.placementRootFolderId) deny("slot has no explicit destination root");
  if (
    realized.some((rep) => rep.root_folder_id !== null && rep.root_folder_id !== slot.rootFolderId)
  )
    deny("realized and current profile roots disagree");
  const root = await checkedRoot(db, scope, effective.roots.placementRootFolderId);
  return {
    resourceRef,
    domain,
    profileId: profile.id,
    slotKey: slot.key,
    rootFolderId: root.id,
    rootPath: root.path,
    rootRealPath: root.realPath,
    ...(effective.roots.overrideRevision > 0 || effective.roots.primaryOverrideRevision > 0
      ? {
          rootOverrideRevision: effective.roots.overrideRevision,
          primaryRootOverrideRevision: effective.roots.primaryOverrideRevision,
        }
      : {}),
  };
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !path.isAbsolute(relative) && !relative.split(path.sep).includes("..");
}

/** Validate immediately before journal execution; this is evidence, never a substitute for its capability. */
export async function validateMigrationScopeDestinations(
  db: Db,
  scope: MigrationScope,
  reviewed: MigrationScopeResource,
  destinations: readonly string[]
): Promise<MigrationScopeResource> {
  const current = await resolveMigrationScopeResource(
    db,
    scope,
    reviewed.resourceRef,
    reviewed.slotKey
  );
  if (
    current.profileId !== reviewed.profileId ||
    current.rootFolderId !== reviewed.rootFolderId ||
    current.rootRealPath !== reviewed.rootRealPath ||
    (current.rootOverrideRevision ?? 0) !== (reviewed.rootOverrideRevision ?? 0) ||
    (current.primaryRootOverrideRevision ?? 0) !== (reviewed.primaryRootOverrideRevision ?? 0)
  )
    deny("resource profile/root changed after admission");
  if (destinations.length === 0) deny("import has no verifiable destinations");
  for (const destination of destinations) {
    if (
      !path.isAbsolute(destination) ||
      destination.includes("\0") ||
      !inside(current.rootPath, path.resolve(destination))
    )
      deny("import destination escapes its registered root");
    let ancestor = path.resolve(destination);
    for (;;) {
      try {
        await lstat(ancestor);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          deny("destination ancestor cannot be verified");
        const parent = path.dirname(ancestor);
        if (parent === ancestor) deny("destination has no verifiable ancestor");
        ancestor = parent;
      }
    }
    // Shared guard canonicalizes both sides. lstat above also catches dangling symlinks rather
    // than treating their descendants as ordinary not-yet-created directories.
    if (!(await containExistingPath(current.rootRealPath, ancestor)))
      deny("destination follows a symlink outside its registered root");
  }
  return current;
}
