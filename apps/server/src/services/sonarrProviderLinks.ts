import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import type { TmdbEpisodeIdentity } from "@mediarr/metadata";
import type { DonorFileSnapshot, StatResult } from "@mediarr/migration";
import {
  hasOtherFileOwner,
  isMissingSonarrFile,
  sonarrEpisodeTitleKey,
  type SonarrLinkPlan,
  sourceEpisodeKey,
} from "./sonarrReviewedLinks.js";

/**
 * `rebind` moves a file onto the episodes its titles prove. `release` takes a file off episodes that
 * another reviewed file proves to be its own, and links whichever of its own titles are proven: the
 * way to resolve a file whose content TMDB does not list (a film cut into episodes, a pilot movie).
 *
 * `accept` and `detach` are an administrator's own decision where no provider proof exists: keep the
 * links as they are (part two of what TMDB lists as one episode), or take the file off an episode it
 * is not. A decision is remembered until the source, the file or its links change.
 */
export type SonarrProviderSelection = {
  path: string;
  disposition: "link" | "retain" | "rebind" | "release" | "accept" | "detach";
};
const isDecision = (disposition: SonarrProviderSelection["disposition"]) =>
  disposition === "accept" || disposition === "detach";
type Probe = (path: string) => Promise<StatResult | null>;
/** What the donor says about the episode being looked up: lets a lookup cross-check the title. */
export type SonarrLookupContext = {
  seriesTvdbId: string;
  native: NonNullable<DonorFileSnapshot["files"][number]["sonarrEpisodeLinks"]>[number];
  /** True when another donor episode of the same series carries the same title. */
  titleShared: boolean;
  /** The same for the spelling-tolerant title (`looseEpisodeTitleKey`). */
  looseTitleShared?: boolean;
};
type Lookup = (tvdbId: string, context?: SonarrLookupContext) => Promise<TmdbEpisodeIdentity>;
/** `moveFrom`: a TVDB-only duplicate episode whose alias moves to its TMDB twin. */
type Alias = { identityId: string; value: string; alreadyVerified: boolean; moveFrom?: string };

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

/** A file a provider review could not verify: held with the refusal instead of failing the batch. */
export type SonarrProviderRefusal = { path: string; reason: "provider-review-refused"; detail: string };
/** Files and native episodes one provider review may cover (owner-approved 2026-12-10). */
export const SONARR_PROVIDER_REVIEW_FILES = 500;
export const SONARR_PROVIDER_REVIEW_EPISODES = 1000;

const PART_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, i: 1, ii: 2, iii: 3, iv: 4, v: 5 };
const PART_SUFFIX = /[\s:,\-]*(?:\(|\b(?:part|pt\.?|deel)\s+)(\d|one|two|three|four|five|i{1,3}|iv|v)\)?\s*$/;
/**
 * A title without what TVDB and TMDB spell differently for the same episode: articles, accents,
 * "vs."/"versus" and how a part is written ("(1)", "Part One", "(I)"). The part number itself stays,
 * so parts never match each other or an unnumbered title.
 */
export function looseEpisodeTitleKey(title: string | null | undefined): string | null {
  let text = (title ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/&/g, " and ").replace(/\bvs\.?(?=\s)/g, "versus");
  const part = PART_SUFFIX.exec(text);
  if (part) text = text.slice(0, part.index);
  const base = text.replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ")
    .filter((word) => !/^(?:the|an?|de|het|een)$/.test(word)).join("");
  if (base.length < 3) return null;
  return part ? base + "#" + (PART_NUMBERS[part[1]!] ?? Number(part[1])) : base;
}

function refusalOf(error: unknown, path: string): SonarrProviderRefusal {
  if (error instanceof AppError && error.statusCode === 409)
    return { path, reason: "provider-review-refused", detail: error.message };
  throw error;
}

/** The loose key as a claim, kept apart from exact keys ("~" never occurs in an exact key). */
const looseClaim = (title: string | null | undefined) => {
  const key = looseEpisodeTitleKey(title);
  return key ? "~" + key : null;
};
const titleKeys = (title: string | null | undefined) =>
  [sonarrEpisodeTitleKey(title ?? null), looseClaim(title)].filter((key): key is string => Boolean(key));

export async function resolveSonarrProviderSelection(
  snapshot: DonorFileSnapshot,
  selection: readonly SonarrProviderSelection[],
  lookup: Lookup,
  /** When given, a file that cannot be verified is collected here instead of failing the review. */
  refused?: SonarrProviderRefusal[]
) {
  const wanted = new Set(selection.map((row) => row.path));
  const filesByPath = Map.groupBy(snapshot.files.filter((file) => wanted.has(file.donorPath)),
    (file) => file.donorPath);
  const episodeClaims = Map.groupBy(snapshot.files.flatMap((file) => file.sonarrEpisodeLinks ?? []),
    (episode) => episode.tvdbId);
  const titleClaims = new Map<string, number>();
  const titlesBySeries = new Map<string, Set<string>>();
  const donorFileTitles = new Map<string, Set<string>>();
  for (const file of snapshot.files) {
    for (const episode of new Map((file.sonarrEpisodeLinks ?? []).map((e) => [e.tvdbId, e])).values()) {
      for (const key of titleKeys(episode.title)) {
        const claim = JSON.stringify([file.externalId, key]);
        titleClaims.set(claim, (titleClaims.get(claim) ?? 0) + 1);
        titlesBySeries.set(file.externalId, (titlesBySeries.get(file.externalId) ?? new Set()).add(key));
        donorFileTitles.set(file.donorPath, (donorFileTitles.get(file.donorPath) ?? new Set()).add(key));
      }
    }
  }
  const files: { item: SonarrProviderSelection; file: DonorFileSnapshot["files"][number];
    episodes: NonNullable<DonorFileSnapshot["files"][number]["sonarrEpisodeLinks"]> }[] = [];
  let episodeCount = 0;
  for (const item of [...selection].sort((a, b) => a.path.localeCompare(b.path))) {
    const [file, duplicate] = filesByPath.get(item.path) ?? [];
    const episodes = file?.sonarrEpisodeLinks;
    if (!file || duplicate || file.domain !== "episode" || !file.sonarrFileId ||
        (!isDecision(item.disposition) && (!episodes?.length ||
          episodes.some((episode) => !Number.isSafeInteger(episode.tvdbId) ||
            Number(episode.tvdbId) < 1 || episodeClaims.get(episode.tvdbId)?.length !== 1)))) {
      const message = "A selected file has no unique native Sonarr episode evidence.";
      if (!refused) conflict(message);
      refused.push({ path: item.path, reason: "provider-review-refused", detail: message });
      continue;
    }
    episodeCount += episodes?.length ?? 0;
    if (episodeCount > SONARR_PROVIDER_REVIEW_EPISODES)
      conflict(`Select at most ${SONARR_PROVIDER_REVIEW_EPISODES} Sonarr episodes per provider review.`);
    files.push({ item, file, episodes: episodes ?? [] });
  }
  const resolved = await Promise.all(files.map(async ({ item, file, episodes }) => {
    const shared = (key: string | null) =>
      !key || (titleClaims.get(JSON.stringify([file.externalId, key])) ?? 0) > 1;
    try {
      return {
        item,
        file,
        /** Every title the donor gives an episode with a file in this series. */
        donorTitles: titlesBySeries.get(file.externalId) ?? new Set<string>(),
        /** The titles the donor gives each file. */
        donorFileTitles,
        /** What the donor says the file holds, and whether another of its episodes shares a title. */
        native: episodes,
        titleShared: (title: string | null) => shared(sonarrEpisodeTitleKey(title)),
        episodes: isDecision(item.disposition) ? [] : (await Promise.all(episodes.map(async (native) => {
          try {
            return {
              native,
              provider: await lookup(String(native.tvdbId), {
                seriesTvdbId: file.externalId, native,
                titleShared: shared(sonarrEpisodeTitleKey(native.title)),
                looseTitleShared: shared(looseClaim(native.title)),
              }),
            };
          } catch {
            // A released file may hold content TMDB does not list; only its proven titles are linked.
            if (item.disposition === "release") return null;
            return conflict("TMDB could not uniquely verify a selected Sonarr episode.");
          }
        }))).filter((row) => row !== null),
      };
    } catch (error) {
      if (!refused) throw error;
      refused.push(refusalOf(error, item.path));
      return null;
    }
  }));
  if (refused) refused.sort((a, b) => a.path.localeCompare(b.path));
  return resolved.filter((row): row is NonNullable<typeof row> => row !== null);
}

type ResolvedSelection = Awaited<ReturnType<typeof resolveSonarrProviderSelection>>;

/** The series' episodes, each marked when it carries a verified TMDB episode identity. */
async function tmdbCatalogue(db: Db, seriesId: string) {
  const rows = await db.selectFrom("episodes as e")
    .leftJoin("external_aliases as a", (join) => join.onRef("a.identity_id", "=", "e.identity_id")
      .on("a.provider", "=", "tmdb").on("a.namespace", "=", "episode")
      .on("a.confidence", ">=", 0.9).on("a.verified_at", "is not", null))
    .select(["e.identity_id", "e.title", "e.season_number", "e.episode_number", "e.monitored", "a.value as tmdb"])
    .where("e.series_identity_id", "=", seriesId).execute();
  return rows.map((row) => ({ ...row, key: sonarrEpisodeTitleKey(row.title), loose: looseClaim(row.title) }));
}
type CatalogueRow = Awaited<ReturnType<typeof tmdbCatalogue>>[number];

/**
 * The one TMDB episode of the series that carries this title: exactly, or else in a spelling only one
 * TMDB episode has. Null when the title is missing, a placeholder or not unique.
 */
function uniqueTmdbEpisode(catalogue: CatalogueRow[], title: string | null | undefined, exactOnly = false) {
  const key = sonarrEpisodeTitleKey(title ?? null);
  if (placeholderTitle(key)) return null;
  const listed = catalogue.filter((row) => row.tmdb !== null);
  const exact = listed.filter((row) => row.key === key);
  if (exact.length) return exact.length === 1 ? exact[0]! : null;
  const loose = exactOnly ? null : looseClaim(title);
  const spelled = loose ? listed.filter((row) => row.loose === loose) : [];
  return spelled.length === 1 ? spelled[0]! : null;
}

/**
 * The TMDB episode that holds this title, also when TMDB lists the parts of a story as one episode:
 * "Fun Run (2)" is in "Fun Run" as long as TMDB has no separate parts of it.
 */
function containingTmdbEpisode(catalogue: CatalogueRow[], title: string | null | undefined) {
  const own = uniqueTmdbEpisode(catalogue, title);
  const base = looseClaim(title)?.split("#")[0];
  if (own || !base || base === looseClaim(title)) return own;
  const listed = catalogue.filter((row) => row.tmdb !== null);
  const whole = listed.filter((row) => row.loose === base);
  return whole.length === 1 && !listed.some((row) => row.loose?.startsWith(base + "#")) ? whole[0]! : null;
}

/** Two letters can be a real title ("XL"); a bare number of that length cannot be told from a count. */
const placeholderTitle = (key: string | null) =>
  !key || key.length < 2 || /^\d{1,2}$/.test(key) || /^(?:(?:episode|aflevering|chapter|part|deel)\d+|tba|tbd|unknown|pilot)$/.test(key);

/**
 * The TMDB episode whose title, in Mediarr's TMDB catalogue, is the donor's title — and no other
 * episode of the series carries it on either side. TVDB and TMDB often order the same episodes
 * differently (aired versus production order); the unique title is then the stronger proof.
 */
async function tmdbEpisodeByTitle(db: Db, context: SonarrLookupContext): Promise<TmdbEpisodeIdentity | null> {
  if (context.titleShared || placeholderTitle(sonarrEpisodeTitleKey(context.native.title))) return null;
  const series = await db.selectFrom("external_aliases").select(["identity_id", "confidence", "verified_at"])
    .where("provider", "=", "tvdb").where("namespace", "=", "series")
    .where("value", "=", context.seriesTvdbId).limit(2).execute();
  const [owner] = series;
  if (series.length !== 1 || !owner || owner.confidence < 0.9 || !owner.verified_at) return null;
  const tmdbSeries = await db.selectFrom("external_aliases").select(["value", "confidence", "verified_at"])
    .where("provider", "=", "tmdb").where("namespace", "=", "series")
    .where("identity_id", "=", owner.identity_id).limit(2).execute();
  const [tmdbSeriesAlias] = tmdbSeries;
  if (tmdbSeries.length !== 1 || !tmdbSeriesAlias || tmdbSeriesAlias.confidence < 0.9 ||
      !tmdbSeriesAlias.verified_at) return null;
  // Only TMDB episodes count: a TVDB-only duplicate with the same title is what gets corrected.
  const match = uniqueTmdbEpisode(await tmdbCatalogue(db, owner.identity_id), context.native.title,
    context.looseTitleShared !== false);
  if (!match) return null;
  const tmdbEpisode = await db.selectFrom("external_aliases").select(["value", "confidence", "verified_at"])
    .where("provider", "=", "tmdb").where("namespace", "=", "episode")
    .where("identity_id", "=", match.identity_id).limit(2).execute();
  const [episodeAlias] = tmdbEpisode;
  if (tmdbEpisode.length !== 1 || !episodeAlias || episodeAlias.confidence < 0.9 ||
      !episodeAlias.verified_at) return null;
  return {
    tmdbEpisodeId: episodeAlias.value,
    tmdbSeriesId: tmdbSeriesAlias.value,
    season: match.season_number,
    episode: match.episode_number,
  };
}

/** Mediarr's TMDB title for the episode at a provider coordinate, when exactly one exists. */
async function catalogueTitleAt(db: Db, provider: TmdbEpisodeIdentity) {
  const rows = await db.selectFrom("external_aliases as a")
    .innerJoin("episodes as e", "e.identity_id", "a.identity_id")
    .select("e.title").where("a.provider", "=", "tmdb").where("a.namespace", "=", "episode")
    .where("a.value", "=", provider.tmdbEpisodeId).limit(2).execute();
  return rows.length === 1 ? sonarrEpisodeTitleKey(rows[0]!.title) : null;
}

/**
 * Wraps TMDB's TVDB cross-reference with a title check against Mediarr's TMDB catalogue. The
 * cross-reference wins when it lands on the donor's title (or no unique title exists); a unique
 * title match wins when TMDB has no cross-reference or one that points at a different title.
 */
export function sonarrTitleVerifiedLookup(
  db: Db,
  provider: (tvdbId: string) => Promise<TmdbEpisodeIdentity>
): Lookup {
  return async (tvdbId, context) => {
    let found: TmdbEpisodeIdentity | null = null;
    let failure: unknown = null;
    try {
      found = await provider(tvdbId);
    } catch (error) {
      failure = error;
    }
    const byTitle = context ? await tmdbEpisodeByTitle(db, context) : null;
    if (found) {
      if (!byTitle || byTitle.tmdbEpisodeId === found.tmdbEpisodeId) return found;
      const key = sonarrEpisodeTitleKey(context!.native.title);
      return await catalogueTitleAt(db, found) === key ? found : byTitle;
    }
    if (byTitle) return byTitle;
    throw failure;
  };
}
type Review = {
  path: string;
  disposition: SonarrProviderSelection["disposition"];
  episodeIds: string[];
  /** Existing links a correction leaves as they are. */
  keptEpisodeIds?: string[];
  /** What the source says the file holds (`sourceEpisodeKey`). */
  sourceEpisodes: string;
  fileId: number;
  assetId: string | null;
  previousEpisodeId?: string;
  /** Episodes the correction takes away from the file (the first is also `previousEpisodeId`). */
  previousEpisodeIds?: string[];
  /** Vacated episodes no donor file claims by title: they honestly lose their file. */
  releasedEpisodeIds?: string[];
  /** Vacated TVDB-only duplicates of a target: merged into it and no longer monitored. */
  duplicateEpisodeIds?: string[];
  alternatives: { id: string; path: string; missing_since: string | null }[];
  providerIdentities: TmdbEpisodeIdentity[];
  evidence: StatResult;
  aliases: Alias[];
};

async function verifiedOwner(db: Db, provider: string, namespace: string, value: string) {
  const [row, duplicate] = await db.selectFrom("external_aliases")
    .select(["identity_id", "confidence", "verified_at"])
    .where("provider", "=", provider).where("namespace", "=", namespace)
    .where("value", "=", value).limit(2).execute();
  if (!row || duplicate || row.confidence < 0.9 || !row.verified_at)
    conflict("A provider identity is missing, unverified or claimed more than once.");
  return row.identity_id;
}

async function verifyProviderEpisode(db: Db, seriesId: string, provider: TmdbEpisodeIdentity) {
  if (await verifiedOwner(db, "tmdb", "series", provider.tmdbSeriesId) !== seriesId)
    conflict("The verified Sonarr episode belongs to a different series.");
  const identityId = await verifiedOwner(db, "tmdb", "episode", provider.tmdbEpisodeId);
  const local = await db.selectFrom("episodes").select("identity_id")
    .where("series_identity_id", "=", seriesId).where("season_number", "=", provider.season)
    .where("episode_number", "=", provider.episode).limit(2).execute();
  if (local.length !== 1 || local[0]?.identity_id !== identityId)
    conflict("A verified Sonarr target has ambiguous local ownership or episode coordinates.");
  return identityId;
}

export async function verifySonarrMetadataOwners(db: Db, selected: ResolvedSelection) {
  const owners = new Map<number, string>();
  const claimed = new Set<string>();
  for (const { file, episodes } of selected) {
    const seriesId = await verifiedOwner(db, "tvdb", "series", file.externalId);
    for (const { native, provider } of episodes) {
      const identityId = await verifyProviderEpisode(db, seriesId, provider);
      if (claimed.has(identityId)) conflict("More than one selected file claims the same episode.");
      claimed.add(identityId);
      owners.set(native.tvdbId!, identityId);
    }
  }
  return owners;
}

function allowedPath(filePath: string, rootPrefixes: string[]) {
  return path.posix.isAbsolute(filePath) && path.posix.normalize(filePath) === filePath &&
    rootPrefixes.some((root) => filePath.startsWith(root));
}

async function episodeAssets(db: Db, episodeIds: string[]) {
  const direct = db.selectFrom("episode_file_mappings")
    .select("file_asset_id").where("episode_identity_id", "in", episodeIds);
  const represented = db.selectFrom("episode_representation_files as f")
    .innerJoin("episode_representations as r", "r.id", "f.representation_id")
    .select("f.file_asset_id").where("r.episode_identity_id", "in", episodeIds);
  return db.selectFrom("file_assets").select(["id", "path", "missing_since"])
    .where("id", "in", direct.union(represented)).orderBy("id").execute();
}

/**
 * The episodes a reviewed correction takes away from the file. Every new target must be the only
 * TMDB episode in the series with the donor's title. A vacated episode either carries a different,
 * real title (the file provably is not that episode) or is a TVDB-only duplicate without a TMDB
 * identity that shares the target's title (it is merged into its TMDB twin). Air dates are not
 * compared, because TVDB and TMDB often date the same episode differently.
 */
async function previousEpisodesForCorrection(
  db: Db, seriesId: string, directIds: string[], targets: SonarrLinkPlan["files"][number]["targets"]
) {
  const catalogue = await tmdbCatalogue(db, seriesId);
  const targetIds = new Set(targets.map((target) => target.identityId));
  const titles = new Set<string>();
  for (const target of targets) {
    if (!target.identityId || uniqueTmdbEpisode(catalogue, target.native.title)?.identity_id !== target.identityId)
      conflict("Correct only links whose episode content matches by a unique title.");
    for (const key of titleKeys(target.native.title)) titles.add(key);
  }
  const sameTitle = (row: CatalogueRow) =>
    Boolean((row.key && titles.has(row.key)) || (row.loose && titles.has(row.loose)));
  const vacated = directIds.filter((id) => !targetIds.has(id));
  if (!vacated.length || targetIds.size !== targets.length)
    conflict("Correct only a single existing link with independently matching episode content.");
  const duplicates: string[] = [];
  for (const previousId of vacated) {
    const previous = catalogue.find((row) => row.identity_id === previousId);
    if (previous && previous.tmdb === null && sameTitle(previous)) {
      duplicates.push(previousId);
      continue;
    }
    if (!previous || placeholderTitle(previous.key) || sameTitle(previous))
      conflict("The current and corrected Sonarr episode links are not independently distinguishable.");
  }
  return { vacated, duplicates };
}

/**
 * Whether an episode still has its own file when `leaving` moves away: another present file whose
 * donor title is the episode's title. Two files on one episode is what a shifted series looks like
 * at its first link, and the right one stays.
 */
async function ownFiles(
  db: Db, episodeId: string, leaving: string, donorFileTitles: ReadonlyMap<string, ReadonlySet<string>>
): Promise<string[]> {
  const episode = await db.selectFrom("episodes").select("title").where("identity_id", "=", episodeId).executeTakeFirst();
  const keys = titleKeys(episode?.title);
  if (!keys.length) return [];
  const others = await db.selectFrom("episode_file_mappings as m")
    .innerJoin("file_assets as a", "a.id", "m.file_asset_id").select(["a.id", "a.path"])
    .where("m.episode_identity_id", "=", episodeId).where("a.id", "!=", leaving)
    .where("a.missing_since", "is", null).execute();
  return others.filter((row) => keys.some((key) => donorFileTitles.get(row.path)?.has(key))).map((row) => row.id);
}

/**
 * Links an accepted file without a link to the TMDB episode(s) that contain its content. Null when
 * TMDB lists none: the file then stays unlinked. Other files there must be parts of the same story.
 */
async function containingLinkPlan(
  db: Db, catalogue: CatalogueRow[], { file, natives, seriesId, assetId, evidence, donorFileTitles }: {
    file: DonorFileSnapshot["files"][number]; natives: ResolvedSelection[number]["native"]; seriesId: string;
    assetId: string | null; evidence: StatResult; donorFileTitles: ReadonlyMap<string, ReadonlySet<string>>;
  }
): Promise<SonarrLinkPlan["files"][number] | null> {
  const targets = new Map<string, SonarrLinkPlan["files"][number]["targets"][number]>();
  for (const native of natives) {
    const episode = containingTmdbEpisode(catalogue, native.title);
    if (!episode) return null;
    if (targets.has(episode.identity_id)) continue;
    const base = looseClaim(native.title)?.split("#")[0];
    for (const other of await episodeAssets(db, [episode.identity_id])) {
      if (other.missing_since || other.id === assetId) continue;
      if (![...(donorFileTitles.get(other.path) ?? [])].some((key) => key.split("#")[0] === base))
        conflict("Another file is linked to the TMDB episode that contains this one.");
    }
    targets.set(episode.identity_id, { identityId: episode.identity_id, native,
      local: { season: episode.season_number, episode: episode.episode_number } });
  }
  return targets.size ? { file, seriesId, assetId, targets: [...targets.values()], evidence } : null;
}

export async function planSonarrProviderLinks(
  db: Db, selected: ResolvedSelection, probe: Probe, refused: readonly SonarrProviderRefusal[] = []
) {
  const roots = await db.selectFrom("root_folders").select("path")
    .where("domain", "in", ["series", "anime"]).execute();
  const rootPrefixes = roots.map((row) => row.path.replace(/\/$/, "") + "/")
    .filter((root) => root !== "/");
  const plan: SonarrLinkPlan = { files: [], metadataRefreshes: [], held: [] };
  const holds: SonarrProviderRefusal[] = [...refused];
  const reviewed: Review[] = [];
  const claimedTargets = new Set<string>();
  const claimedPhysicalFiles = new Set<string>();
  /** Vacated episode → its own file(s) that stay, per leaving file. */
  const covering = new Map<string, string[]>();
  const coverKey = (assetId: string | null, episodeId: string) => assetId + "|" + episodeId;
  for (const { item, file, episodes, native: natives, titleShared, donorTitles, donorFileTitles } of selected) {
    // Claims count only once the whole file is verified; a refused file is held, not half-claimed.
    const fileTargets = new Set<string>();
    try {
    if (!allowedPath(item.path, rootPrefixes))
      conflict("A selected Sonarr path is outside the canonical series roots.");
    const evidence = await probe(item.path);
    if (!evidence || !evidence.deviceId || !evidence.inode || !evidence.mtime ||
        !Number.isSafeInteger(evidence.linkCount) || (evidence.linkCount ?? 0) < 1 ||
        file.sizeBytes <= 0 || evidence.sizeBytes !== file.sizeBytes)
      conflict("A selected Sonarr file is unavailable or its size has changed.");
    const physicalKey = JSON.stringify([evidence.deviceId, evidence.inode]);
    if (claimedPhysicalFiles.has(physicalKey))
      conflict("Selected Sonarr paths refer to the same physical file.");
    const seriesId = await verifiedOwner(db, "tvdb", "series", file.externalId);
    const targets: SonarrLinkPlan["files"][number]["targets"] = [];
    const aliases: Alias[] = [];
    const corrects = item.disposition === "rebind" || item.disposition === "release";
    const releaseCatalogue = item.disposition === "release" ? await tmdbCatalogue(db, seriesId) : null;
    for (const { native, provider } of episodes) {
      // A release links only what the title proves; a bare cross-reference is not enough for it.
      if (releaseCatalogue && uniqueTmdbEpisode(releaseCatalogue, native.title)?.tmdb !== provider.tmdbEpisodeId)
        continue;
      const identityId = await verifyProviderEpisode(db, seriesId, provider);
      if (claimedTargets.has(identityId) || fileTargets.has(identityId))
        conflict("A verified Sonarr target has ambiguous local ownership or episode coordinates.");
      fileTargets.add(identityId);
      const value = String(native.tvdbId);
      const existingAliases = await db.selectFrom("external_aliases")
        .select(["identity_id", "value", "confidence", "verified_at"])
        .where("provider", "=", "tvdb").where("namespace", "=", "episode")
        .where((eb) => eb.or([eb("value", "=", value), eb("identity_id", "=", identityId)])).execute();
      // A TVDB-only duplicate may hand its claim to the TMDB twin; the correction must retire it.
      const [duplicateClaim] = existingAliases;
      const moveFrom = corrects && existingAliases.length === 1 && duplicateClaim &&
        duplicateClaim.identity_id !== identityId && duplicateClaim.value === value &&
        duplicateClaim.confidence >= 0.9 && duplicateClaim.verified_at
        ? duplicateClaim.identity_id : undefined;
      if (!moveFrom && (existingAliases.length > 1 || existingAliases.some((row) => row.identity_id !== identityId ||
          row.value !== value || row.confidence < 0.9 || !row.verified_at)))
        conflict("An existing TVDB episode claim differs from the new provider proof.");
      aliases.push({ identityId, value, alreadyVerified: !moveFrom && existingAliases.length === 1,
        ...(moveFrom ? { moveFrom } : {}) });
      targets.push({ identityId, native, local: { season: provider.season, episode: provider.episode } });
    }
    let episodeIds = aliases.map((alias) => alias.identityId);
    let linkPlan: SonarrLinkPlan["files"][number] | null = null;
    const asset = await db.selectFrom("file_assets").selectAll().where("path", "=", item.path)
      .executeTakeFirst();
    const duplicatePhysical = await db.selectFrom("file_assets").select("id")
      .where("device_id", "=", evidence.deviceId).where("inode", "=", evidence.inode)
      .where("path", "!=", item.path).executeTakeFirst();
    if (duplicatePhysical) conflict("Another Mediarr asset claims the selected physical file.");
    let alternatives: Review["alternatives"] = [];
    let previousEpisodeIds: string[] | undefined;
    let releasedEpisodeIds: string[] | undefined;
    let keptEpisodeIds: string[] | undefined;
    let duplicateEpisodeIds: string[] = [];
    if (item.disposition === "accept" && !asset) {
      linkPlan = await containingLinkPlan(db, await tmdbCatalogue(db, seriesId),
        { file, natives, seriesId, assetId: null, evidence, donorFileTitles });
      if (linkPlan) episodeIds = linkPlan.targets.map((target) => target.identityId!);
    } else if (item.disposition === "link") {
      if (asset) conflict("The selected file already has a Mediarr asset. Review it as an existing link.");
      alternatives = await episodeAssets(db, episodeIds);
      for (const alternative of alternatives) {
        if (!alternative.missing_since || !await isMissingSonarrFile(alternative.path, rootPrefixes))
          conflict("A selected episode already has an active or unverified file.");
      }
      linkPlan = { file, seriesId, assetId: null, targets, evidence };
    } else {
      if (!asset || asset.missing_since || asset.post_processing_until ||
          Number(asset.size_bytes) !== evidence.sizeBytes ||
          (asset.device_id && asset.device_id !== evidence.deviceId) ||
          (asset.inode && asset.inode !== evidence.inode) ||
          (asset.mtime && asset.mtime !== evidence.mtime) ||
          await hasOtherFileOwner(db, asset.id, seriesId))
        conflict("An existing Sonarr asset no longer matches its physical evidence or series.");
      const direct = await db.selectFrom("episode_file_mappings").select("episode_identity_id")
        .where("file_asset_id", "=", asset.id).execute();
      const representations = await db.selectFrom("episode_representation_files as f")
        .innerJoin("episode_representations as r", "r.id", "f.representation_id")
        .select("r.episode_identity_id").where("f.file_asset_id", "=", asset.id).execute();
      const movieOwners = await db.selectFrom("movie_edition_files").select("file_asset_id")
        .where("file_asset_id", "=", asset.id)
        .union(db.selectFrom("movie_representation_files").select("file_asset_id")
          .where("file_asset_id", "=", asset.id)).executeTakeFirst();
      if (movieOwners) conflict("A movie also claims the selected Sonarr asset.");
      if (isDecision(item.disposition)) {
        const catalogue = await tmdbCatalogue(db, seriesId);
        const linked = [...new Set([...direct, ...representations].map((row) => row.episode_identity_id))].sort();
        const own = new Set(natives.flatMap((native) => titleKeys(native.title)));
        if (item.disposition === "detach") {
          if (!linked.length || representations.length)
            conflict("Only a file with a direct episode link can be taken off it.");
          if (catalogue.some((row) => linked.includes(row.identity_id) &&
              ((row.key && own.has(row.key)) || (row.loose && own.has(row.loose)))))
            conflict("The file's own title proves its current episode link. Confirm that link instead.");
          previousEpisodeIds = linked;
          releasedEpisodeIds = linked;
          keptEpisodeIds = [];
        } else {
          for (const native of natives) {
            const proven = titleShared(native.title) ? null : containingTmdbEpisode(catalogue, native.title);
            if (proven && linked.length && !linked.includes(proven.identity_id))
              conflict("The file's title is another TMDB episode. Correct the link instead of keeping it.");
          }
          episodeIds = linked;
          if (!linked.length) {
            linkPlan = await containingLinkPlan(db, catalogue, { file, natives, seriesId, assetId: asset.id, evidence, donorFileTitles });
            if (linkPlan) episodeIds = linkPlan.targets.map((target) => target.identityId!);
          }
        }
      } else if (corrects) {
        if (representations.length || !asset.device_id || !asset.inode || !asset.mtime ||
            asset.import_revision !== null)
          conflict("A Sonarr correction requires stable evidence and a direct, unrepresented legacy link.");
        const directIds = direct.map((row) => row.episode_identity_id);
        const targetIds = new Set(episodeIds);
        // Which links a release gives up is settled below, once the corrections that claim them are known.
        const correction = item.disposition === "release"
          ? { vacated: directIds.filter((id) => !targetIds.has(id)), duplicates: [] }
          : await previousEpisodesForCorrection(db, seriesId, directIds, targets);
        previousEpisodeIds = correction.vacated;
        duplicateEpisodeIds = correction.duplicates;
        if (aliases.some((alias) => alias.moveFrom && !correction.duplicates.includes(alias.moveFrom)))
          conflict("An existing TVDB episode claim differs from the new provider proof.");
        const released = [...correction.duplicates];
        for (const id of previousEpisodeIds.filter((candidate) => !correction.duplicates.includes(candidate))) {
          const row = await db.selectFrom("episodes").select("title").where("identity_id", "=", id)
            .executeTakeFirst();
          if (!titleKeys(row?.title).some((key) => donorTitles.has(key))) released.push(id);
          covering.set(coverKey(asset.id, id), await ownFiles(db, id, asset.id, donorFileTitles));
        }
        releasedEpisodeIds = released;
        keptEpisodeIds = directIds.filter((id) => !previousEpisodeIds!.includes(id));
        alternatives = episodeIds.length ? await episodeAssets(db, episodeIds) : [];
      } else if (direct.length !== episodeIds.length ||
          [...direct, ...representations].some((row) => !episodeIds.includes(row.episode_identity_id)))
        conflict("Existing episode links differ from the verified Sonarr file.");
    }
    reviewed.push({
      ...item, episodeIds, evidence, aliases, alternatives, fileId: file.sonarrFileId!,
      sourceEpisodes: sourceEpisodeKey(file),
      providerIdentities: episodes.map((episode) => episode.provider),
      assetId: asset?.id ?? null,
      ...(previousEpisodeIds ? {
        previousEpisodeId: previousEpisodeIds[0], previousEpisodeIds,
        releasedEpisodeIds: releasedEpisodeIds ?? [], duplicateEpisodeIds, keptEpisodeIds: keptEpisodeIds ?? [],
      } : {}),
    });
    if (linkPlan) plan.files.push(linkPlan);
    for (const target of fileTargets) claimedTargets.add(target);
    claimedPhysicalFiles.add(physicalKey);
    } catch (error) {
      holds.push(refusalOf(error, item.path));
    }
  }
  // A correction holds while every episode it vacates is taken over by another kept file (or still has
  // its own) and its target is free. Holding one correction can break another, so repeat until
  // nothing changes. A release gives up exactly the episodes a kept correction claims.
  for (let changed = true; changed;) {
    changed = false;
    const claimed = new Set(reviewed.flatMap((row) => row.episodeIds));
    const corrections = reviewed.filter((row) => row.previousEpisodeIds !== undefined);
    for (const row of corrections) {
      if (row.disposition !== "release") continue;
      const taken = row.previousEpisodeIds!.filter((id) =>
        corrections.some((other) => other !== row && other.episodeIds.includes(id)));
      if (taken.length === row.previousEpisodeIds!.length) continue;
      row.keptEpisodeIds = [...row.keptEpisodeIds!, ...row.previousEpisodeIds!.filter((id) => !taken.includes(id))];
      row.previousEpisodeIds = taken;
      row.previousEpisodeId = taken[0]!;
    }
    const vacatedOwners = new Map(corrections.map((row) => [row.assetId, new Set(row.previousEpisodeIds)]));
    const keepsOwnFile = (row: Review, id: string) =>
      (covering.get(coverKey(row.assetId, id)) ?? []).some((owner) => !vacatedOwners.get(owner)?.has(id));
    for (const row of corrections) {
      try {
        const released = new Set(row.releasedEpisodeIds);
        if (!row.previousEpisodeIds!.length)
          conflict("No reviewed file proves to be an episode this file is linked to.");
        if (row.previousEpisodeIds!.some((id) => !claimed.has(id) && !released.has(id) && !keepsOwnFile(row, id)))
          conflict("Include a verified file for every episode that would lose its current link.");
        for (const alternative of row.alternatives) {
          if (alternative.id === row.assetId) continue;
          const vacating = vacatedOwners.get(alternative.id);
          if (vacating?.size) {
            const owned = await db.selectFrom("episode_file_mappings").select("episode_identity_id")
              .where("file_asset_id", "=", alternative.id)
              .where("episode_identity_id", "in", row.episodeIds).execute();
            if (owned.every((link) => vacating.has(link.episode_identity_id))) continue;
          }
          if (!alternative.missing_since || !await isMissingSonarrFile(alternative.path, rootPrefixes))
            conflict("A corrected episode has an active or unverified file outside the correction.");
        }
      } catch (error) {
        holds.push(refusalOf(error, row.path));
        reviewed.splice(reviewed.indexOf(row), 1);
        changed = true;
        break;
      }
    }
  }
  plan.held = holds.sort((a, b) => a.path.localeCompare(b.path));
  return { plan, reviewed };
}

export async function applySonarrProviderRebinds(db: Db, reviewed: Review[]) {
  if (!db.isTransaction) throw new Error("Reviewed Sonarr corrections require an owning transaction.");
  let corrected = 0;
  for (const row of reviewed) {
    if (!row.previousEpisodeIds?.length) continue;
    if (!row.assetId || (!row.episodeIds.length && row.disposition !== "release" && row.disposition !== "detach"))
      conflict("A reviewed Sonarr correction has incomplete ownership.");
    for (const previousId of row.previousEpisodeIds) {
      const removed = await db.deleteFrom("episode_file_mappings")
        .where("file_asset_id", "=", row.assetId).where("episode_identity_id", "=", previousId)
        .executeTakeFirst();
      if (Number(removed.numDeletedRows) !== 1)
        conflict("A reviewed Sonarr correction changed during Apply.");
    }
    const kept = await db.selectFrom("episode_file_mappings").select("episode_identity_id")
      .where("file_asset_id", "=", row.assetId).execute();
    const missing = row.episodeIds.filter((id) => !kept.some((k) => k.episode_identity_id === id));
    const expected = new Set(row.keptEpisodeIds ?? row.episodeIds);
    if (kept.length !== (row.keptEpisodeIds ? expected.size : row.episodeIds.length - missing.length) ||
        kept.some((link) => !expected.has(link.episode_identity_id)))
      conflict("A reviewed Sonarr correction changed during Apply.");
    if (missing.length)
      await db.insertInto("episode_file_mappings")
        .values(missing.map((id) => ({ file_asset_id: row.assetId!, episode_identity_id: id }))).execute();
    // A merged duplicate passes its monitoring to the TMDB twin and is no longer searched for.
    const duplicates = row.duplicateEpisodeIds ?? [];
    if (duplicates.length) {
      const monitored = await db.selectFrom("episodes").select("monitored")
        .where("identity_id", "in", duplicates).where("monitored", "=", 1).executeTakeFirst();
      if (monitored)
        await db.updateTable("episodes").set({ monitored: 1, updated_at: nowIso() })
          .where("identity_id", "in", row.episodeIds).execute();
      await db.updateTable("episodes").set({ monitored: 0, updated_at: nowIso() })
        .where("identity_id", "in", duplicates).execute();
    }
    corrected++;
  }
  return corrected;
}

/** Remembers what an administrator settled without provider proof; proof replaces an older decision. */
export async function recordSonarrLinkDecisions(db: Db, reviewed: Review[], actor: string): Promise<number> {
  if (!db.isTransaction) throw new Error("Reviewed Sonarr decisions require an owning transaction.");
  let recorded = 0;
  for (const row of reviewed) {
    if (!isDecision(row.disposition) && row.disposition !== "release") {
      await db.deleteFrom("source_link_decisions").where("source_app", "=", "sonarr")
        .where("path", "=", row.path).execute();
      continue;
    }
    const decision = {
      source_episodes: row.sourceEpisodes,
      episode_ids: JSON.stringify([...new Set([...(row.keptEpisodeIds ?? []), ...row.episodeIds])].sort()),
      size_bytes: row.evidence.sizeBytes, decided_at: nowIso(), decided_by: actor,
    };
    await db.insertInto("source_link_decisions").values({ source_app: "sonarr", path: row.path, ...decision })
      .onConflict((oc) => oc.columns(["source_app", "path"]).doUpdateSet(decision)).execute();
    recorded++;
  }
  return recorded;
}

export async function applySonarrProviderAliases(db: Db, reviewed: Review[]) {
  if (!db.isTransaction) throw new Error("Reviewed Sonarr aliases require an owning transaction.");
  const identities = new IdentityRepository(db);
  let written = 0;
  for (const row of reviewed) {
    for (const alias of row.aliases.filter((candidate) => candidate.moveFrom)) {
      const moved = await db.updateTable("external_aliases").set({ identity_id: alias.identityId })
        .where("provider", "=", "tvdb").where("namespace", "=", "episode")
        .where("value", "=", alias.value).where("identity_id", "=", alias.moveFrom!).executeTakeFirst();
      if (Number(moved.numUpdatedRows) !== 1) conflict("A reviewed TVDB identity was claimed during Apply.");
      written++;
    }
    for (const alias of row.aliases.filter((candidate) => !candidate.alreadyVerified && !candidate.moveFrom)) {
      const result = await identities.setExternalAlias(alias.identityId, {
        provider: "tvdb", namespace: "episode", value: alias.value,
      });
      if (result.conflictId) conflict("A reviewed TVDB identity was claimed during Apply.");
      written++;
    }
  }
  return written;
}
