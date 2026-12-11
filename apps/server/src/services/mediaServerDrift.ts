import { nowIso, type Db } from "@mediarr/database";
import type { MediaServerMovieItem } from "@mediarr/integrations";
import { posix } from "node:path";

/** One request reads at most this many server items; a larger library reports a partial result. */
const MAX_SERVER_ITEMS = 20_000;
const SAMPLE = 25;

export interface MediaServerPathMapping {
  /** path prefix as Mediarr sees it */
  mediarrPath: string;
  /** the same folder as the media server sees it */
  serverPath: string;
}

export interface MediaServerDriftReport {
  version: 1;
  serverItems: number;
  mediarrFiles: number;
  /** true when the server listed more than one request reads: the "missing" class is then skipped */
  truncated: boolean;
  /** none of the server's paths fall under a Mediarr root — usually a missing path mapping */
  unmapped: boolean;
  /** Mediarr roots with no server item under them (unmapped or not indexed): never called "missing" */
  unindexedRoots: string[];
  /** the server sees Mediarr's own paths, so listed files can be sent to it for a rescan */
  refreshable: boolean;
  /** Mediarr files the media server does not list */
  missingOnServer: {
    count: number;
    sample: { resourceRef: string; title: string; path: string }[];
  };
  /**
   * FE079: files imported more than ten minutes (and at most seven days) ago that the server does
   * not list yet: "not visible in the media server". Younger imports are only counted as pending.
   */
  recentNotVisible?: {
    count: number;
    pending: number;
    sample: { resourceRef: string; title: string; importedAt: string }[];
  };
  /** server items under a Mediarr root that Mediarr does not know */
  unknownToMediarr: { count: number; sample: { title: string; path: string }[] };
  /** same file, but the server matched it to a different TMDB/IMDb title */
  metadataConflicts: {
    count: number;
    sample: {
      resourceRef: string;
      title: string;
      path: string;
      serverTitle: string;
      field: "tmdb" | "imdb";
      mediarr: string;
      server: string;
    }[];
  };
}

const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
const under = (target: string, root: string) => target === root || target.startsWith(`${root}/`);

/** Server path → Mediarr path through the longest matching mapping (identity when none applies). */
export function toMediarrPath(serverPath: string, mappings: MediaServerPathMapping[]): string {
  const target = norm(serverPath);
  const match = mappings
    .map((m) => ({ from: norm(m.serverPath), to: norm(m.mediarrPath) }))
    .filter((m) => m.from && under(target, m.from))
    .sort((a, b) => b.from.length - a.from.length)[0];
  return match ? match.to + target.slice(match.from.length) : target;
}

/** Mediarr file → server file. Configured mappings are a boundary, never a request to try a
 * broader library refresh. Apply exactly one longest-prefix mapping, without mapping the result
 * again; this also supports servers on Windows independently of Mediarr's own platform.
 */
export function toServerPath(localPath: string, mappings: MediaServerPathMapping[]): string {
  const canonical = (value: string): string => {
    const slashes = value.replace(/\\/g, "/");
    if (
      !slashes ||
      /[\u0000-\u001f\u007f]/.test(slashes) ||
      (!slashes.startsWith("/") && !/^[a-z]:\//i.test(slashes)) ||
      slashes.split("/").some((part) => part === "." || part === "..")
    )
      throw new Error("Media-server path mappings require absolute paths without traversal");
    const normalized = posix.normalize(slashes);
    const unc = slashes.startsWith("//") ? `/${normalized}` : normalized;
    return unc === "/" ? "/" : unc.replace(/\/+$/, "");
  };
  const target = canonical(localPath);
  if (mappings.length === 0) return target;
  const candidates = mappings
    .map((mapping) => ({
      from: canonical(mapping.mediarrPath),
      to: canonical(mapping.serverPath),
    }))
    .filter((mapping) =>
      mapping.from === "/" ? target.startsWith("/") : under(target, mapping.from)
    )
    .sort((left, right) => right.from.length - left.from.length);
  const chosen = candidates[0];
  if (!chosen) throw new Error("No media-server path mapping matches this imported file");
  if (
    candidates.some(
      (mapping) => mapping.from.length === chosen.from.length && mapping.to !== chosen.to
    )
  )
    throw new Error("Media-server path mapping is ambiguous for this imported file");
  const suffix = target.slice(chosen.from.length).replace(/^\/+/, "");
  return suffix ? `${chosen.to === "/" ? "" : chosen.to}/${suffix}` : chosen.to;
}

interface OwnedFile {
  fileAssetId: string;
  sizeBytes: number | string | null;
  mtime: string | null;
  /** FE079: when Mediarr first recorded the file (the import time for imported files) */
  discoveredAt: string;
  resourceRef: string;
  identityId: string;
  title: string;
  path: string;
}

async function movieFiles(db: Db, identityId?: string): Promise<OwnedFile[]> {
  const rows = await db
    .selectFrom("movie_edition_files as l")
    .innerJoin("movie_editions as e", "e.id", "l.edition_id")
    .innerJoin("file_assets as f", "f.id", "l.file_asset_id")
    .innerJoin("movies as m", "m.identity_id", "e.movie_identity_id")
    .select([
      "f.id as fileAssetId",
      "f.size_bytes as sizeBytes",
      "f.mtime",
      "f.discovered_at as discoveredAt",
      "m.identity_id as identityId",
      "m.title",
      "f.path",
    ])
    .where("f.missing_since", "is", null)
    .$if(identityId !== undefined, (q) => q.where("m.identity_id", "=", identityId!))
    .unionAll(
      db
        .selectFrom("movie_representation_files as l")
        .innerJoin("movie_representations as r", "r.id", "l.representation_id")
        .innerJoin("movie_editions as e", "e.id", "r.edition_id")
        .innerJoin("file_assets as f", "f.id", "l.file_asset_id")
        .innerJoin("movies as m", "m.identity_id", "e.movie_identity_id")
        .select([
          "f.id as fileAssetId",
          "f.size_bytes as sizeBytes",
          "f.mtime",
          "f.discovered_at as discoveredAt",
          "m.identity_id as identityId",
          "m.title",
          "f.path",
        ])
        .where("f.missing_since", "is", null)
        .$if(identityId !== undefined, (q) => q.where("m.identity_id", "=", identityId!))
    )
    .$if(identityId !== undefined, q => q.limit(251))
    .execute();
  return rows.map((row) => ({ ...row, resourceRef: `movie:${row.identityId}` }));
}

async function episodeFiles(db: Db, identityId?: string): Promise<OwnedFile[]> {
  const rows = await db
    .selectFrom("episode_file_mappings as l")
    .innerJoin("episodes as ep", "ep.identity_id", "l.episode_identity_id")
    .innerJoin("series as s", "s.identity_id", "ep.series_identity_id")
    .innerJoin("file_assets as f", "f.id", "l.file_asset_id")
    .select([
      "f.id as fileAssetId",
      "f.size_bytes as sizeBytes",
      "f.mtime",
      "f.discovered_at as discoveredAt",
      "s.identity_id as identityId",
      "s.title",
      "ep.season_number",
      "ep.episode_number",
      "f.path",
    ])
    .where("f.missing_since", "is", null)
    .$if(identityId !== undefined, (q) => q.where("s.identity_id", "=", identityId!))
    .unionAll(
      db
        .selectFrom("episode_representation_files as l")
        .innerJoin("episode_representations as r", "r.id", "l.representation_id")
        .innerJoin("episodes as ep", "ep.identity_id", "r.episode_identity_id")
        .innerJoin("series as s", "s.identity_id", "ep.series_identity_id")
        .innerJoin("file_assets as f", "f.id", "l.file_asset_id")
        .select([
          "f.id as fileAssetId",
          "f.size_bytes as sizeBytes",
          "f.mtime",
          "f.discovered_at as discoveredAt",
          "s.identity_id as identityId",
          "s.title",
          "ep.season_number",
          "ep.episode_number",
          "f.path",
        ])
        .where("f.missing_since", "is", null)
        .$if(identityId !== undefined, (q) => q.where("s.identity_id", "=", identityId!))
    )
    .$if(identityId !== undefined, q => q.limit(251))
    .execute();
  const pad = (n: number) => String(n).padStart(2, "0");
  return rows.map((row) => ({
    fileAssetId: row.fileAssetId,
    sizeBytes: row.sizeBytes,
    mtime: row.mtime,
    discoveredAt: row.discoveredAt,
    resourceRef: `series:${row.identityId}`,
    identityId: row.identityId,
    title: `${row.title} S${pad(row.season_number)}E${pad(row.episode_number)}`,
    path: row.path,
  }));
}

/** FE079: how long a media server gets to pick up a new import, and how far back we look. */
export const VISIBILITY_GRACE_MS = 10 * 60 * 1000;
export const VISIBILITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Pure: whether a file the server does not list is a recent import past its grace period. */
export function importVisibility(
  discoveredAt: string,
  now: number
): "pending" | "not-visible" | "older" {
  const at = Date.parse(discoveredAt);
  if (!Number.isFinite(at)) return "older";
  const age = now - at;
  if (age < VISIBILITY_GRACE_MS) return "pending";
  return age <= VISIBILITY_WINDOW_MS ? "not-visible" : "older";
}

/** Options shared by the drift and play-state reads. */
export interface MediaServerReadOptions {
  /** private library roots (the adult root): server items under them are never reported */
  privateRoots?: string[];
  /** test clock for the FE079 visibility window */
  now?: number;
}

/**
 * The adult domain is always excluded from media-server drift and play state (ADULT_DOMAIN_PLAN):
 * files bound to adult items and anything under a private root are neither reported nor recorded.
 */
async function privateMedia(db: Db, options: MediaServerReadOptions) {
  const rows = await db
    .selectFrom("adult_scenes as a")
    .innerJoin("file_assets as f", "f.id", "a.file_asset_id")
    .select(["f.id", "f.path"])
    .execute();
  const ids = new Set(rows.map((row) => row.id));
  const paths = new Set(rows.map((row) => norm(row.path)));
  const roots = (options.privateRoots ?? []).map(norm).filter(Boolean);
  return {
    ids,
    hides: (local: string) => paths.has(local) || roots.some((root) => under(local, root)),
  };
}

/** Exact, present canonical asset bindings only; adult-bound files never participate. */
export async function titleMediaServerFiles(db: Db, kind: "movie" | "series", identityId: string, options: MediaServerReadOptions = {}) {
  const hidden = await privateMedia(db, options);
  const rows = kind === "movie" ? await movieFiles(db, identityId) : await episodeFiles(db, identityId);
  return { limited: rows.length >= 251, files: [...new Map(rows.filter(row => !hidden.ids.has(row.fileAssetId) && !hidden.hides(norm(row.path))).map(row => [row.fileAssetId, row])).values()].sort((a, b) => a.fileAssetId.localeCompare(b.fileAssetId)) };
}

/**
 * Media-server drift and metadata conflicts (master TODO 339). Read-only: compares the Movie or
 * Series episode files Mediarr owns with what one Plex/Jellyfin/Emby server lists — files the
 * server does not show, server items under Mediarr's roots that Mediarr does not know, and (for
 * movies, where both sides carry title ids) files the server matched to a different TMDB/IMDb
 * title. Nothing is changed on either side; each finding is review work (refresh the server, fix
 * the match there, or import/identify in Mediarr).
 */
export async function mediaServerDrift(
  db: Db,
  kind: "movie" | "episode",
  listPage: (
    cursor: string | null
  ) => Promise<{ items: MediaServerMovieItem[]; next: string | null }>,
  mappings: MediaServerPathMapping[] = [],
  options: MediaServerReadOptions = {}
): Promise<MediaServerDriftReport> {
  const now = options.now ?? Date.now();
  const hidden = await privateMedia(db, options);
  const roots = (
    await db
      .selectFrom("root_folders")
      .select("path")
      .where("domain", "=", kind === "movie" ? "movie" : "series")
      .execute()
  ).map((row) => norm(row.path));
  const linked = (kind === "movie" ? await movieFiles(db) : await episodeFiles(db)).filter(
    (row) => !hidden.ids.has(row.fileAssetId) && !hidden.hides(norm(row.path))
  );
  const files = new Map<string, OwnedFile>();
  for (const row of linked) files.set(norm(row.path), row);
  // episode items carry no reliable show ids, so only movies are checked for title conflicts
  const aliases =
    kind !== "movie"
      ? []
      : await db
          .selectFrom("external_aliases")
          .select(["identity_id", "provider", "value"])
          .where("namespace", "=", "movie")
          .where("provider", "in", ["tmdb", "imdb"])
          .execute();
  const ids = new Map<string, { tmdb: Set<string>; imdb: Set<string> }>();
  for (const alias of aliases) {
    const entry = ids.get(alias.identity_id) ?? { tmdb: new Set(), imdb: new Set() };
    entry[alias.provider as "tmdb" | "imdb"].add(alias.value.toLowerCase());
    ids.set(alias.identity_id, entry);
  }

  const report: MediaServerDriftReport = {
    version: 1,
    serverItems: 0,
    mediarrFiles: files.size,
    truncated: false,
    unmapped: false,
    unindexedRoots: [],
    refreshable: mappings.length === 0,
    missingOnServer: { count: 0, sample: [] },
    recentNotVisible: { count: 0, pending: 0, sample: [] },
    unknownToMediarr: { count: 0, sample: [] },
    metadataConflicts: { count: 0, sample: [] },
  };
  const seen = new Set<string>();
  const hits = new Map<string, number>(roots.map((root) => [root, 0]));
  const rootOf = (target: string) =>
    roots.filter((root) => under(target, root)).sort((a, b) => b.length - a.length)[0];
  let cursor: string | null = null;
  do {
    const page = await listPage(cursor);
    for (const item of page.items) {
      report.serverItems += 1;
      for (const serverPath of item.paths) {
        const local = toMediarrPath(serverPath, mappings);
        if (hidden.hides(local)) continue;
        const root = rootOf(local);
        if (!root) continue;
        hits.set(root, (hits.get(root) ?? 0) + 1);
        seen.add(local);
        const owned = files.get(local);
        if (!owned) {
          report.unknownToMediarr.count += 1;
          if (report.unknownToMediarr.sample.length < SAMPLE)
            report.unknownToMediarr.sample.push({ title: item.title, path: local });
          continue;
        }
        const known = ids.get(owned.identityId);
        for (const field of ["tmdb", "imdb"] as const) {
          const server = item[field]?.toLowerCase();
          // a conflict needs evidence on both sides; a missing id is not a disagreement
          if (!server || !known || known[field].size === 0 || known[field].has(server)) continue;
          report.metadataConflicts.count += 1;
          if (report.metadataConflicts.sample.length < SAMPLE)
            report.metadataConflicts.sample.push({
              resourceRef: owned.resourceRef,
              title: owned.title,
              path: local,
              serverTitle: item.title,
              field,
              mediarr: [...known[field]].join(", "),
              server,
            });
          break;
        }
      }
    }
    cursor = page.next;
    if (cursor && report.serverItems >= MAX_SERVER_ITEMS) {
      report.truncated = true;
      break;
    }
  } while (cursor);

  const indexed = new Set([...hits].filter(([, count]) => count > 0).map(([root]) => root));
  report.unmapped = report.serverItems > 0 && indexed.size === 0;
  report.unindexedRoots = report.serverItems > 0 ? roots.filter((root) => !indexed.has(root)) : [];
  // only a complete listing that reaches a root can say a file under it is absent from the server
  if (!report.truncated)
    for (const [key, file] of files) {
      const root = rootOf(key);
      if (seen.has(key) || !root || !indexed.has(root)) continue;
      report.missingOnServer.count += 1;
      if (report.missingOnServer.sample.length < SAMPLE)
        report.missingOnServer.sample.push({
          resourceRef: file.resourceRef,
          title: file.title,
          path: file.path,
        });
      const visibility = importVisibility(file.discoveredAt, now);
      if (visibility === "pending") report.recentNotVisible!.pending += 1;
      else if (visibility === "not-visible") {
        report.recentNotVisible!.count += 1;
        if (report.recentNotVisible!.sample.length < SAMPLE)
          report.recentNotVisible!.sample.push({
            resourceRef: file.resourceRef,
            title: file.title,
            importedAt: file.discoveredAt,
          });
      }
    }
  return report;
}

export interface MediaServerPlayStateReport {
  version: 1;
  serverItems: number;
  /** Mediarr files whose watched state was recorded */
  recorded: number;
  played: number;
  /** server items that carried no user data (Jellyfin/Emby without a configured user) */
  withoutUserData: number;
  truncated: boolean;
}

/**
 * Watched state for Movie and episode files (TODO 334). Reads the server's listing and records,
 * per Mediarr file the server lists, whether that item is played. Unknown is never stored as
 * unwatched; a later read replaces the earlier one. Evidence only: retention may require it.
 */
export async function recordMediaServerPlayStates(
  db: Db,
  integrationId: string,
  kind: "movie" | "episode",
  listPage: (
    cursor: string | null
  ) => Promise<{ items: MediaServerMovieItem[]; next: string | null }>,
  mappings: MediaServerPathMapping[] = [],
  options: MediaServerReadOptions = {}
): Promise<MediaServerPlayStateReport> {
  const hidden = await privateMedia(db, options);
  const linked = (kind === "movie" ? await movieFiles(db) : await episodeFiles(db)).filter(
    (row) => !hidden.ids.has(row.fileAssetId) && !hidden.hides(norm(row.path))
  );
  const files = new Map<string, OwnedFile>();
  for (const row of linked) files.set(norm(row.path), row);
  const report: MediaServerPlayStateReport = {
    version: 1,
    serverItems: 0,
    recorded: 0,
    played: 0,
    withoutUserData: 0,
    truncated: false,
  };
  const states = new Map<string, { played: boolean; lastPlayedAt: string | null }>();
  let cursor: string | null = null;
  do {
    const page = await listPage(cursor);
    for (const item of page.items) {
      report.serverItems += 1;
      if (item.played === null) {
        report.withoutUserData += 1;
        continue;
      }
      for (const serverPath of item.paths) {
        const local = toMediarrPath(serverPath, mappings);
        if (hidden.hides(local)) continue;
        const owned = files.get(local);
        if (!owned) continue;
        // one file listed under two items (merged versions): played on either counts
        const prior = states.get(owned.fileAssetId);
        states.set(owned.fileAssetId, {
          played: item.played || (prior?.played ?? false),
          lastPlayedAt:
            [item.lastPlayedAt, prior?.lastPlayedAt ?? null]
              .filter((value): value is string => value !== null)
              .sort()
              .at(-1) ?? null,
        });
      }
    }
    cursor = page.next;
    if (cursor && report.serverItems >= MAX_SERVER_ITEMS) {
      report.truncated = true;
      break;
    }
  } while (cursor);
  const observedAt = nowIso();
  const byId = new Map(linked.map((file) => [file.fileAssetId, file]));
  for (const [fileAssetId, state] of states) {
    const file = byId.get(fileAssetId)!;
    const values = {
      played: state.played ? 1 : 0,
      last_played_at: state.lastPlayedAt,
      observed_at: observedAt,
      file_size_bytes: file.sizeBytes,
      file_mtime: file.mtime,
    };
    await db
      .insertInto("media_server_play_states")
      .values({ integration_id: integrationId, file_asset_id: fileAssetId, ...values })
      .onConflict((c) => c.columns(["integration_id", "file_asset_id"]).doUpdateSet(values))
      .execute();
    report.recorded += 1;
    if (state.played) report.played += 1;
  }
  // a complete read is the server's whole answer: earlier evidence it no longer reports (removed,
  // now without user data, or for a file no library item uses any more) is dropped
  if (!report.truncated) {
    const stored = await db
      .selectFrom("media_server_play_states")
      .select("file_asset_id")
      .where("integration_id", "=", integrationId)
      .execute();
    // the other kind's evidence is its own read's business; anything else unreported goes
    const other = new Set(
      (kind === "movie" ? await episodeFiles(db) : await movieFiles(db)).map(
        (file) => file.fileAssetId
      )
    );
    const stale = stored
      .map((row) => row.file_asset_id)
      .filter((id) => hidden.ids.has(id) || (!states.has(id) && !other.has(id)));
    for (let index = 0; index < stale.length; index += 500)
      await db
        .deleteFrom("media_server_play_states")
        .where("integration_id", "=", integrationId)
        .where("file_asset_id", "in", stale.slice(index, index + 500))
        .execute();
  }
  return report;
}

/** Whether an enabled media server reported this file played, for its current size and mtime. */
export async function mediaServerPlayed(db: Db, fileAssetId: string): Promise<boolean> {
  const rows = await db
    .selectFrom("media_server_play_states as s")
    .innerJoin("integrations as i", "i.id", "s.integration_id")
    .innerJoin("file_assets as f", "f.id", "s.file_asset_id")
    .select(["s.file_size_bytes", "s.file_mtime", "f.size_bytes", "f.mtime"])
    .where("s.file_asset_id", "=", fileAssetId)
    .where("s.played", "=", 1)
    .where("i.enabled", "=", 1)
    .execute();
  // the evidence holds only for the bytes it was read for
  return rows.some(
    (row) =>
      row.file_size_bytes !== null &&
      row.size_bytes !== null &&
      String(row.file_size_bytes) === String(row.size_bytes) &&
      row.file_mtime === row.mtime
  );
}
