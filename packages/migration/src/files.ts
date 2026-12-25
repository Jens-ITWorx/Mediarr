import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  EpisodeRepresentationRepository,
  MovieRepresentationRepository,
  MusicFileWriteError,
  RepresentationProfileRepository,
  type RepresentationSlot,
  VideoRootOverrideError,
  readEpisodeSlotMonitoring,
  resolveVideoSlot,
  seriesSlotFallback,
  withMusicFileWrite,
  withRepresentationWrite,
} from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";
import type { ArrConnection } from "./arr.js";
import type { SourceInfo } from "./types.js";

/**
 * Library file reconciliation (P0C — media and file truth).
 *
 * The *Arr migration imports identities, aliases and monitoring, but a migrated title without its
 * files is not migrated: Mediarr would call a movie WANTED while a 2 GiB file sits on disk. This
 * module closes that gap safely:
 *
 *  1. READ the donor's file inventory (Radarr `/movie[].movieFile`, Sonarr `/episodefile` +
 *     `/episode` per series) — the same live API the donors' own tools use;
 *  2. MAP each donor path onto Mediarr's own mounts (explicit `from → to` prefixes; identity when
 *     the containers share a layout, as `/Films` and `/Series` do on Unraid);
 *  3. VERIFY every file read-only with `stat` — disk is the truth, the donor is the hint. A file
 *     the donor believes in but the disk lacks is reported, never invented; an unmounted root is
 *     reported as unverifiable, never guessed;
 *  4. LINK verified files to Mediarr identities by deterministic external id (TMDB for movies,
 *     TheTVDB + season/episode for episodes) — never by fuzzy title matching;
 *  5. FILL the representation slot the file realizes (default slot, or HD/UHD by resolution);
 *  6. never touch a file: no move, rename, delete, hardlink, chmod — only `stat` and rows.
 *
 * The engine is idempotent (a second run over unchanged input changes nothing), batched (bounded
 * memory per chunk), abortable and resumable (re-running simply converges), and it produces a
 * report that explains every decision, including the ones it refused to make.
 */

// ---------------------------------------------------------------------------
// donor file inventory
// ---------------------------------------------------------------------------

export interface DonorMediaInfo {
  container: string | null;
  durationSeconds: number | null;
  video: {
    codec: string | null;
    width: number | null;
    height: number | null;
    hdrFormats: string[];
    bitDepth: number | null;
  } | null;
  audio: { codec: string; channels: number | null; language: string | null }[];
  subtitles: { language: string | null; forced: boolean; hearingImpaired: boolean }[];
  bitrate: number | null;
  /** Completeness of donor-reported required audio/video component rates, not a container probe. */
  bitrateCompleteness?: "complete" | "incomplete";
  analyzedAt: string;
  /** provenance: this is what the donor reported, not a Mediarr ffprobe pass */
  source: string;
}

export interface DonorFile {
  domain: "movie" | "episode" | "track";
  /** deterministic identity key on the donor side: tmdb id (movie) or tvdb id (series) */
  provider: "tmdb" | "tvdb" | "musicbrainz";
  externalId: string;
  itemTitle: string;
  /** episode files only — a season pack/multi-episode file lists every episode it carries */
  season?: number;
  episodes?: number[];
  sonarrEpisodeLinks?: SonarrEpisodeLink[];
  sonarrSeriesId?: number;
  sonarrFileId?: number;
  /** track files only (lidarr): the album (MusicBrainz release-group id) and the recordings/positions */
  album?: { musicbrainzId: string | null; title: string };
  recordings?: string[];
  trackNumbers?: { disc: number; track: number }[];
  donorPath: string;
  sizeBytes: number;
  dateAdded: string | null;
  quality: string | null;
  resolution: number | null;
  languages: string[];
  mediaInfo: DonorMediaInfo | null;
}

export interface SonarrEpisodeLink {
  sonarrEpisodeId?: number;
  season: number;
  episode: number;
  tvdbId: number | null;
  title: string | null;
  airDate: string | null;
  monitored: boolean | null;
}

export interface DonorFileSnapshot {
  source: SourceInfo;
  files: DonorFile[];
  /** every library item the donor knows, with whether the donor believes it has a file */
  items: {
    provider: "tmdb" | "tvdb" | "musicbrainz";
    externalId: string;
    title: string;
    hasFile: boolean;
  }[];
  /** donor root folders (already donor-side paths) */
  rootFolders: string[];
}

const API_PREFIX: Record<string, string> = {
  radarr: "/api/v3",
  sonarr: "/api/v3",
  lidarr: "/api/v1",
};

export async function readDonorFiles(
  http: HttpRequester,
  conn: ArrConnection,
  options: {
    onProgress?: (done: number, total: number) => void;
    signal?: AbortSignal;
    strictRadarrInventory?: true;
    reviewSonarrEpisodes?: true;
    includeSonarrHistoryIdentity?: true;
  } = {}
): Promise<DonorFileSnapshot> {
  if (conn.app !== "radarr" && conn.app !== "sonarr" && conn.app !== "lidarr") {
    throw new Error(`file reconciliation supports radarr, sonarr and lidarr, not ${conn.app}`);
  }
  const base = conn.url.replace(/\/+$/, "");
  const prefix = API_PREFIX[conn.app]!;
  const get = async <T>(route: string): Promise<T> => {
    const res = await http.request(`${base}${prefix}${route}`, {
      headers: { "x-api-key": conn.apiKey, accept: "application/json" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return res.json() as T;
  };

  const status = await get<{ version?: string }>("/system/status");
  const rootFolders = ((await get<{ path?: string }[]>("/rootfolder").catch(() => [])) ?? [])
    .map((r) => str(r.path))
    .filter((p): p is string => p != null);
  const snapshot: DonorFileSnapshot = {
    source: { app: conn.app, version: status?.version ?? null, location: base },
    files: [],
    items: [],
    rootFolders,
  };

  if (conn.app === "radarr") {
    const response = await get<Record<string, unknown>[]>("/movie");
    if (options.strictRadarrInventory && (!Array.isArray(response) || response.some(row =>
      !row || typeof row !== "object" || typeof row.hasFile !== "boolean" ||
      (row.hasFile && (!row.movieFile || typeof (row.movieFile as {path?:unknown}).path !== "string" ||
        !Number.isSafeInteger(row.tmdbId) || Number(row.tmdbId) <= 0)))))
      throw new Error("Incomplete Radarr file inventory.");
    const movies = response ?? [];
    let done = 0;
    for (const m of movies) {
      const tmdbId = num(m.tmdbId);
      const title = str(m.title) ?? "unnamed";
      if (tmdbId == null) continue;
      const file = m.movieFile as Record<string, unknown> | undefined;
      const hasFile = m.hasFile === true && !!file && typeof file.path === "string";
      snapshot.items.push({ provider: "tmdb", externalId: String(tmdbId), title, hasFile });
      if (hasFile) {
        snapshot.files.push({
          domain: "movie",
          provider: "tmdb",
          externalId: String(tmdbId),
          itemTitle: title,
          donorPath: file.path as string,
          sizeBytes: num(file.size) ?? 0,
          dateAdded: str(file.dateAdded),
          quality: qualityName(file.quality),
          resolution: qualityResolution(file.quality),
          languages: languageNames(file.languages),
          mediaInfo: donorMediaInfo(file, conn.app),
        });
      }
      options.onProgress?.(++done, movies.length);
    }
    return snapshot;
  }

  if (conn.app === "lidarr") {
    // Lidarr: per artist one /album (numeric album id → MusicBrainz release-group id), one /track
    // (trackFileId → recordings/positions) and one /trackfile (paths, sizes, quality, media info).
    const artists = (await get<Record<string, unknown>[]>("/artist")) ?? [];
    let doneArtists = 0;
    for (const a of artists) {
      if (options.signal?.aborted) throw new Error("aborted");
      const mbId = str(a.foreignArtistId);
      const sourceId = num(a.id);
      const artistName = str(a.artistName) ?? str(a.name) ?? "unnamed";
      if (!mbId || sourceId == null) {
        options.onProgress?.(++doneArtists, artists.length);
        continue;
      }
      const stats = (a.statistics as Record<string, unknown> | undefined) ?? {};
      snapshot.items.push({
        provider: "musicbrainz",
        externalId: mbId,
        title: artistName,
        hasFile: (num(stats.trackFileCount) ?? 0) > 0,
      });
      const [albums, tracks, trackFiles] = await Promise.all([
        get<Record<string, unknown>[]>(`/album?artistId=${sourceId}`),
        get<Record<string, unknown>[]>(`/track?artistId=${sourceId}`),
        get<Record<string, unknown>[]>(`/trackfile?artistId=${sourceId}`),
      ]);
      const albumById = new Map<number, { musicbrainzId: string | null; title: string }>();
      for (const al of albums ?? []) {
        const id = num(al.id);
        if (id == null) continue;
        albumById.set(id, {
          musicbrainzId: str(al.foreignAlbumId),
          title: str(al.title) ?? "untitled",
        });
      }
      const byFile = new Map<number, { recording: string | null; disc: number; track: number }[]>();
      for (const t of tracks ?? []) {
        const fileId = num(t.trackFileId);
        if (!fileId) continue;
        const list = byFile.get(fileId) ?? [];
        list.push({
          recording: str(t.foreignRecordingId),
          disc: num(t.mediumNumber) ?? 1,
          track: num(t.absoluteTrackNumber) ?? Number.parseInt(str(t.trackNumber) ?? "0", 10) ?? 0,
        });
        byFile.set(fileId, list);
      }
      for (const f of trackFiles ?? []) {
        const fileId = num(f.id);
        const filePath = str(f.path);
        const albumId = num(f.albumId);
        if (fileId == null || !filePath || albumId == null) continue;
        const carried = byFile.get(fileId) ?? [];
        snapshot.files.push({
          domain: "track",
          provider: "musicbrainz",
          externalId: mbId,
          itemTitle: artistName,
          album: albumById.get(albumId) ?? { musicbrainzId: null, title: "unknown album" },
          recordings: carried.map((c) => c.recording).filter((r): r is string => r != null),
          trackNumbers: carried.map((c) => ({ disc: c.disc, track: c.track })),
          donorPath: filePath,
          sizeBytes: num(f.size) ?? 0,
          dateAdded: str(f.dateAdded),
          quality: qualityName(f.quality),
          resolution: null,
          languages: [],
          mediaInfo: donorMediaInfo(f, conn.app),
        });
      }
      options.onProgress?.(++doneArtists, artists.length);
    }
    return snapshot;
  }

  const seriesInventory = await get<Record<string, unknown>[]>("/series");
  if (options.reviewSonarrEpisodes && (!Array.isArray(seriesInventory) ||
    seriesInventory.some(row => !row || !Number.isSafeInteger(row.id) || Number(row.id) <= 0 ||
      !Number.isSafeInteger(row.tvdbId) || Number(row.tvdbId) <= 0) ||
    new Set(seriesInventory.map(row => row.id)).size !== seriesInventory.length))
    throw new Error("Incomplete Sonarr series inventory.");
  const series = seriesInventory ?? [];
  let done = 0;
  for (const s of series) {
    if (options.signal?.aborted) throw new Error("aborted");
    const tvdbId = num(s.tvdbId);
    const sourceId = num(s.id);
    const title = str(s.title) ?? "unnamed";
    if (tvdbId == null || sourceId == null) {
      options.onProgress?.(++done, series.length);
      continue;
    }
    const stats = (s.statistics as Record<string, unknown> | undefined) ?? {};
    const hasFile = (num(stats.episodeFileCount) ?? 0) > 0;
    snapshot.items.push({
      provider: "tvdb",
      externalId: String(tvdbId),
      title,
      hasFile,
    });
    const [episodeFiles, episodes] = await Promise.all([
      get<Record<string, unknown>[]>(`/episodefile?seriesId=${sourceId}`),
      get<Record<string, unknown>[]>(`/episode?seriesId=${sourceId}`),
    ]);
    if (options.reviewSonarrEpisodes) {
      if (!Array.isArray(episodeFiles) || !Array.isArray(episodes) ||
        (hasFile && episodeFiles.length === 0) ||
        episodeFiles.some(row => !row || !Number.isSafeInteger(row.id) || Number(row.id) <= 0 ||
          typeof row.path !== "string" || !row.path.trim()))
        throw new Error("Incomplete Sonarr episode inventory.");
      const fileIds = new Set(episodeFiles.map(row => row.id));
      if (fileIds.size !== episodeFiles.length || episodes.some(row =>
        !row || !Number.isSafeInteger(row.episodeFileId) || Number(row.episodeFileId) < 0 ||
        (row.episodeFileId !== 0 && (!fileIds.has(row.episodeFileId) ||
          !Number.isSafeInteger(row.seasonNumber) || !Number.isSafeInteger(row.episodeNumber)))))
        throw new Error("Incomplete Sonarr episode file relationships.");
    }
    // episodeFileId → the episodes that file carries (multi-episode files list several)
    const byFile = new Map<number, SonarrEpisodeLink[]>();
    for (const e of episodes ?? []) {
      const fileId = num(e.episodeFileId);
      const season = num(e.seasonNumber);
      const episode = num(e.episodeNumber);
      if (!fileId || season == null || episode == null) continue;
      const list = byFile.get(fileId) ?? [];
      list.push({
        ...(options.includeSonarrHistoryIdentity && Number.isSafeInteger(e.id) && Number(e.id) > 0
          ? { sonarrEpisodeId: Number(e.id) } : {}),
        season, episode,
        tvdbId: num(e.tvdbId),
        title: str(e.title),
        airDate: str(e.airDate),
        monitored: typeof e.monitored === "boolean" ? e.monitored : null,
      });
      byFile.set(fileId, list);
    }
    for (const f of episodeFiles ?? []) {
      const fileId = num(f.id);
      const filePath = str(f.path);
      if (fileId == null || !filePath) continue;
      const carried = byFile.get(fileId) ?? [];
      const season = num(f.seasonNumber) ?? carried[0]?.season ?? null;
      if (options.reviewSonarrEpisodes && season == null)
        throw new Error("A Sonarr file has no season coordinates.");
      if (season == null) continue;
      snapshot.files.push({
        domain: "episode",
        provider: "tvdb",
        externalId: String(tvdbId),
        itemTitle: title,
        season,
        episodes: carried
          .filter((c) => c.season === season)
          .map((c) => c.episode)
          .sort((a, b) => a - b),
        ...(options.reviewSonarrEpisodes ? {
          ...(options.includeSonarrHistoryIdentity ? { sonarrSeriesId: sourceId } : {}),
          sonarrFileId: fileId,
          sonarrEpisodeLinks: [...carried].sort((a, b) => a.season - b.season || a.episode - b.episode),
        } : {}),
        donorPath: filePath,
        sizeBytes: num(f.size) ?? 0,
        dateAdded: str(f.dateAdded),
        quality: qualityName(f.quality),
        resolution: qualityResolution(f.quality),
        languages: languageNames(f.languages),
        mediaInfo: donorMediaInfo(f, conn.app),
      });
    }
    options.onProgress?.(++done, series.length);
  }
  return snapshot;
}

// ---------------------------------------------------------------------------
// reconciliation
// ---------------------------------------------------------------------------

export interface PathMapping {
  /** donor-side prefix, e.g. `/movies` */
  from: string;
  /** Mediarr-side prefix, e.g. `/Films` */
  to: string;
}

export interface StatResult {
  sizeBytes: number;
  mtime: string;
  deviceId?: string;
  inode?: string;
  linkCount?: number;
}

/** Read-only file probe: resolves to the identity of a regular file, `null` when absent. */
export type StatProbe = (filePath: string) => Promise<StatResult | null>;

export interface ReconcileOptions {
  mode: "preview" | "apply";
  /** Reviewed new Radarr paths only. Existing file records and representation links are outside scope. */
  reviewedMovieLinks?: ReadonlyMap<string, { identityId: string; editionId: string }>;
  pathMappings?: PathMapping[];
  stat: StatProbe;
  /** directories that are mounted in this process — an unmounted root is reported, never guessed */
  rootExists?: (dir: string) => Promise<boolean>;
  batchSize?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, phase: string) => void;
  /** cap for per-item lists in the report (counts are always complete) */
  sampleLimit?: number;
}

export interface ReconcileFinding {
  title: string;
  externalId: string;
  season?: number;
  episodes?: number[];
  donorPath: string;
  mediarrPath?: string;
  reason: string;
}

export interface ReconcileReport {
  source: SourceInfo;
  mode: "preview" | "apply";
  startedAt: string;
  finishedAt: string;
  domain: "movie" | "series" | "music";
  pathMappings: PathMapping[];
  sonarrIdentity?: { version: 1; retained: number; linked: number; held: number };
  /** Historic exact-path alternates included in the retained identity count. */
  sonarrHistoricalAlternates?: number;
  sonarrHeldReasons?: Record<string, number>;
  counts: {
    donorItems: number;
    donorItemsWithFiles: number;
    donorFiles: number;
    /** donor files whose item exists in Mediarr by external id */
    matchedIdentity: number;
    /** verified on disk and linked (or would be, in preview) */
    verified: number;
    /** verified, but disk size differs from the donor's record (disk wins) */
    sizeMismatch: number;
    /** donor path resolves under a root that is not mounted here */
    unverifiable: number;
    /** root mounted but the file is absent */
    missingOnDisk: number;
    /** donor item has no Mediarr identity (external id not migrated) */
    unmatchedItem: number;
    /** episode file references an episode row Mediarr does not have */
    unmatchedEpisode: number;
    /** track file references an album/track Mediarr does not have */
    unmatchedTrack: number;
    /** Mediarr already knew a linked, present file the donor does not list */
    mediarrOnlyFiles: number;
    /** previously linked Mediarr files that are now gone from disk (marked, never deleted) */
    markedMissing: number;
  };
  changes: {
    assetsCreated: number;
    assetsUpdated: number;
    linksCreated: number;
    representationsFilled: number;
    markedMissing: number;
    /**
     * links of an item whose donor file was just verified, to files missing for longer than
     * `STALE_MISSING_LINK_GRACE_MS` (the link is forgotten; the file record and history stay)
     */
    staleLinksRemoved?: number;
  };
  unmountedRoots: string[];
  findings: {
    unmatched: ReconcileFinding[];
    missingOnDisk: ReconcileFinding[];
    sizeMismatch: ReconcileFinding[];
    unverifiable: ReconcileFinding[];
    sonarrHeld?: ReconcileFinding[];
  };
}

export async function reconcileDonorFiles(
  db: Db,
  snapshot: DonorFileSnapshot,
  options: ReconcileOptions
): Promise<ReconcileReport> {
  const reviewedLinks = options.reviewedMovieLinks;
  if (reviewedLinks && (snapshot.source.app !== "radarr" || snapshot.files.length !== reviewedLinks.size ||
      snapshot.files.some(file=>file.domain !== "movie")))
    throw new Error("New movie links require a Radarr snapshot.");
  const apply = options.mode === "apply";
  const mappings = normalizeMappings(options.pathMappings ?? []);
  const batchSize = Math.max(1, options.batchSize ?? 200);
  const sampleLimit = options.sampleLimit ?? 200;
  const rootExists = options.rootExists ?? (async () => true);
  const startedAt = nowIso();
  const domain: "movie" | "series" | "music" =
    snapshot.source.app === "radarr"
      ? "movie"
      : snapshot.source.app === "lidarr"
        ? "music"
        : "series";

  const report: ReconcileReport = {
    source: snapshot.source,
    mode: options.mode,
    startedAt,
    finishedAt: startedAt,
    domain,
    pathMappings: mappings,
    counts: {
      donorItems: snapshot.items.length,
      donorItemsWithFiles: snapshot.items.filter((i) => i.hasFile).length,
      donorFiles: snapshot.files.length,
      matchedIdentity: 0,
      verified: 0,
      sizeMismatch: 0,
      unverifiable: 0,
      missingOnDisk: 0,
      unmatchedItem: 0,
      unmatchedEpisode: 0,
      unmatchedTrack: 0,
      mediarrOnlyFiles: 0,
      markedMissing: 0,
    },
    changes: {
      assetsCreated: 0,
      assetsUpdated: 0,
      linksCreated: 0,
      representationsFilled: 0,
      markedMissing: 0,
    },
    unmountedRoots: [],
    findings: { unmatched: [], missingOnDisk: [], sizeMismatch: [], unverifiable: [] },
  };
  const sample = (list: ReconcileFinding[], f: ReconcileFinding): void => {
    if (list.length < sampleLimit) list.push(f);
  };

  // identity map by external id — deterministic, never fuzzy
  const provider = domain === "movie" ? "tmdb" : domain === "music" ? "musicbrainz" : "tvdb";
  const namespace = domain === "movie" ? "movie" : domain === "music" ? "artist" : "series";
  const identityByExternal = new Map<string, string>();
  const aliasRows = await db
    .selectFrom("external_aliases")
    .select(["identity_id", "value"])
    .where("provider", "=", provider)
    .where("namespace", "=", namespace)
    .execute();
  for (const r of aliasRows) identityByExternal.set(String(r.value), r.identity_id);

  // mounted-root check, memoized per donor root
  const rootState = new Map<string, boolean>();
  const mountedFor = async (mediarrPath: string, recordUnmounted = true): Promise<boolean> => {
    const donorRoot = snapshot.rootFolders.find((r) => {
      const mapped = mapPath(r, mappings).replace(/\/+$/, "");
      return mediarrPath === mapped || mediarrPath.startsWith(mapped + "/");
    });
    const root = donorRoot ? mapPath(donorRoot, mappings) : path.posix.dirname(mediarrPath);
    let state = rootState.get(root);
    if (state === undefined) {
      state = await rootExists(root);
      rootState.set(root, state);
      if (!state && recordUnmounted) report.unmountedRoots.push(root);
    }
    return state;
  };

  const seenPaths = new Set<string>();
  const touchedIdentities = new Set<string>();
  const total = snapshot.files.length;
  let done = 0;

  for (let start = 0; start < snapshot.files.length; start += batchSize) {
    if (options.signal?.aborted) throw new Error("aborted");
    const batch = snapshot.files.slice(start, start + batchSize);
    for (const file of batch) {
      done++;
      const reviewed = reviewedLinks?.get(file.donorPath);
      if (reviewedLinks && !reviewed) throw new Error("The movie path was not reviewed.");
      const identityId = reviewed?.identityId ?? identityByExternal.get(file.externalId);
      const finding = (reason: string, mediarrPath?: string): ReconcileFinding => ({
        title: file.itemTitle,
        externalId: file.externalId,
        ...(file.season != null ? { season: file.season } : {}),
        ...(file.episodes ? { episodes: file.episodes } : {}),
        donorPath: file.donorPath,
        ...(mediarrPath ? { mediarrPath } : {}),
        reason,
      });
      if (!identityId) {
        report.counts.unmatchedItem++;
        sample(
          report.findings.unmatched,
          finding(`no Mediarr identity for ${provider}:${file.externalId}`)
        );
        continue;
      }
      report.counts.matchedIdentity++;
      touchedIdentities.add(identityId);

      const mediarrPath = mapPath(file.donorPath, mappings);
      if (!(await mountedFor(mediarrPath))) {
        report.counts.unverifiable++;
        sample(
          report.findings.unverifiable,
          finding("root folder is not mounted in Mediarr", mediarrPath)
        );
        continue;
      }
      const probe = await options.stat(mediarrPath);
      if (!probe) {
        if (reviewedLinks) throw new Error("A selected Radarr file disappeared after review.");
        report.counts.missingOnDisk++;
        sample(report.findings.missingOnDisk, finding("file not found on disk", mediarrPath));
        if (apply) report.changes.markedMissing += await markMissingByPath(db, mediarrPath);
        continue;
      }
      seenPaths.add(mediarrPath);
      if (file.sizeBytes > 0 && probe.sizeBytes !== file.sizeBytes) {
        report.counts.sizeMismatch++;
        sample(
          report.findings.sizeMismatch,
          finding(
            `donor size ${file.sizeBytes} ≠ disk size ${probe.sizeBytes} (disk recorded)`,
            mediarrPath
          )
        );
      }
      report.counts.verified++;

      // -- upsert the asset (disk truth; donor media info only when Mediarr has none) -------------
      const persistFile = async (db: Db, admittedFileId?: string): Promise<void> => {
        const existing = await db
          .selectFrom("file_assets")
          .selectAll()
          .where("path", "=", mediarrPath)
          .executeTakeFirst();
        if (reviewedLinks && existing)
          throw new Error("A selected movie path was registered after review.");
        if (admittedFileId && existing?.id !== admittedFileId)
          throw new MusicFileWriteError(
            "Music file changed during donor reconciliation; review required."
          );
        // The initial candidate can be absent while this fresh lookup sees a concurrently
        // registered asset. Admit that exact row, then reread both identity and anchor.
        if (file.domain === "track" && apply && existing && !admittedFileId)
          return withMusicFileWrite(db, existing.id, (trx) => persistFile(trx, existing.id));
        if (
          file.domain === "track" &&
          existing &&
          (await db
            .selectFrom("music_file_assignments")
            .select("file_asset_id")
            .where("file_asset_id", "=", existing.id)
            .executeTakeFirst())
        ) {
          report.counts.unmatchedTrack++;
          sample(
            report.findings.unmatched,
            finding(
              "Music file assignments were reviewed; donor links require explicit review",
              mediarrPath
            )
          );
          return;
        }
        let assetId: string;
        const now = nowIso();
        if (existing) {
          assetId = existing.id;
          // The recorded physical identity is part of what this check verifies. A mount that was
          // renumbered by a restart, or a file the source app rewrote in place, leaves the size alone
          // but makes the recorded device, inode or modification time stale; those count as changed
          // so the row is brought back in line with what was just read from disk.
          const identityDrift =
            (probe.mtime != null && existing.mtime !== probe.mtime) ||
            (probe.deviceId != null && existing.device_id !== probe.deviceId) ||
            (probe.inode != null && existing.inode !== probe.inode);
          const changed =
            Number(existing.size_bytes) !== probe.sizeBytes ||
            identityDrift ||
            existing.missing_since != null ||
            (existing.media_info == null && file.mediaInfo != null) ||
            (existing.import_quality == null && file.quality != null);
          if (changed) {
            report.changes.assetsUpdated++;
            if (apply) {
              await db
                .updateTable("file_assets")
                .set({
                  size_bytes: probe.sizeBytes,
                  mtime: probe.mtime,
                  device_id: probe.deviceId ?? existing.device_id,
                  inode: probe.inode ?? existing.inode,
                  link_count: probe.linkCount ?? existing.link_count,
                  media_info:
                    existing.media_info ?? (file.mediaInfo ? JSON.stringify(file.mediaInfo) : null),
                  import_quality: existing.import_quality ?? file.quality,
                  verified_at: now,
                  missing_since: null,
                  updated_at: now,
                })
                .where("id", "=", existing.id)
                .execute();
            }
          } else if (apply) {
            await db
              .updateTable("file_assets")
              .set({ verified_at: now })
              .where("id", "=", existing.id)
              .execute();
          }
        } else {
          assetId = randomUUID();
          report.changes.assetsCreated++;
          if (apply) {
            await db
              .insertInto("file_assets")
              .values({
                id: assetId,
                path: mediarrPath,
                size_bytes: probe.sizeBytes,
                mtime: probe.mtime,
                media_info: file.mediaInfo ? JSON.stringify(file.mediaInfo) : null,
                discovered_at: file.dateAdded ?? now,
                verified_at: now,
                missing_since: null,
                created_at: now,
                updated_at: now,
                device_id: probe.deviceId ?? null,
                inode: probe.inode ?? null,
                link_count: probe.linkCount ?? null,
                quick_hash: null,
                import_quality: file.quality,
                post_processing_until: null,
              })
              .execute();
          }
        }

        // -- link to the aggregate + fill the representation slot ----------------------------------
        if (file.domain === "movie") {
          await linkMovie(db, identityId, assetId, mediarrPath, !!existing, file, apply, report, reviewed);
        } else if (file.domain === "track") {
          await linkTracks(db, identityId, assetId, !!existing, file, apply, report, (r) =>
            sample(report.findings.unmatched, finding(r, mediarrPath))
          );
        } else {
          await linkEpisodes(db, identityId, assetId, mediarrPath, !!existing, file, apply, report, (r) =>
            sample(report.findings.unmatched, finding(r, mediarrPath))
          );
        }
      };
      if (file.domain === "track" && apply) {
        const candidate = await db
          .selectFrom("file_assets")
          .select("id")
          .where("path", "=", mediarrPath)
          .executeTakeFirst();
        if (candidate) {
          await withMusicFileWrite(db, candidate.id, (trx) => persistFile(trx, candidate.id));
        } else if (db.isTransaction) await persistFile(db);
        else await db.transaction().execute(persistFile);
      } else await persistFile(db);
    }
    options.onProgress?.(done, total, "files");
  }

  // -- stale links: files Mediarr linked to touched items that the donor no longer lists ----------
  if (touchedIdentities.size > 0 && !reviewedLinks) {
    const linked =
      domain === "movie"
        ? await db
            .selectFrom("movie_editions")
            .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
            .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
            .select([
              "file_assets.id as id",
              "file_assets.path as path",
              "file_assets.missing_since as missing_since",
            ])
            .where("movie_editions.movie_identity_id", "in", [...touchedIdentities])
            .execute()
        : domain === "music"
          ? await db
              .selectFrom("album_groups")
              .innerJoin(
                "album_editions",
                "album_editions.album_group_identity_id",
                "album_groups.identity_id"
              )
              .innerJoin("tracks", "tracks.album_edition_id", "album_editions.id")
              .innerJoin("track_file_mappings", "track_file_mappings.track_id", "tracks.id")
              .innerJoin("file_assets", "file_assets.id", "track_file_mappings.file_asset_id")
              .select([
                "file_assets.id as id",
                "file_assets.path as path",
                "file_assets.missing_since as missing_since",
              ])
              .where("album_groups.artist_identity_id", "in", [...touchedIdentities])
              .execute()
          : await db
              .selectFrom("episodes")
              .innerJoin(
                "episode_file_mappings",
                "episode_file_mappings.episode_identity_id",
                "episodes.identity_id"
              )
              .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
              .select([
                "file_assets.id as id",
                "file_assets.path as path",
                "file_assets.missing_since as missing_since",
              ])
              .where("episodes.series_identity_id", "in", [...touchedIdentities])
              .execute();
    const checked = new Set<string>();
    for (const row of linked) {
      if (seenPaths.has(row.path) || checked.has(row.id)) continue;
      checked.add(row.id);
      if (row.missing_since != null) continue;
      // a previously linked path outside the donor's roots is checked, but its directory is not
      // reported as an "unmounted root" — that list is about the donor's roots only
      if (!(await mountedFor(row.path, false))) continue;
      const probe = await options.stat(row.path);
      if (probe) {
        report.counts.mediarrOnlyFiles++;
        continue;
      }
      report.counts.markedMissing++;
      report.changes.markedMissing++;
      if (apply) {
        await db
          .updateTable("file_assets")
          .set({ missing_since: nowIso(), updated_at: nowIso() })
          .where("id", "=", row.id)
          .execute();
      }
    }
  }

  // -- links to long-missing files of items whose donor file was just verified -------------------
  if (apply && !reviewedLinks && (domain === "movie" || domain === "series") && seenPaths.size > 0) {
    const removed = await unlinkStaleMissingFiles(db, domain === "movie" ? "movie" : "episode", [...seenPaths]);
    if (removed) report.changes.staleLinksRemoved = removed;
  }

  report.finishedAt = nowIso();
  return report;
}

/** A file missing for less than this keeps its links (a remount, a move in progress). */
export const STALE_MISSING_LINK_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Audit 2026-12-24: when the donor replaced a file (an upgrade, a rename outside Mediarr), the old
 * file was marked missing but stayed linked to its episode or movie next to the new one, so 8,219
 * episodes showed only missing files. For every item linked to one of `verifiedPaths` (files just
 * verified present on disk), forget its links to files missing since before the grace period.
 * Nothing else changes: the file records, their history and their representation stay, and an
 * integrity review can retire a record that is no longer linked anywhere. Returns links removed.
 */
export async function unlinkStaleMissingFiles(
  db: Db,
  owner: "movie" | "episode",
  verifiedPaths: readonly string[],
  now: Date = new Date()
): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_MISSING_LINK_GRACE_MS).toISOString();
  let removed = 0;
  for (let offset = 0; offset < verifiedPaths.length; offset += 200) {
    const chunk = verifiedPaths.slice(offset, offset + 200);
    const unlink = async (trx: Db): Promise<number> => {
      const longMissing = trx.selectFrom("file_assets").select("id")
        .where("missing_since", "is not", null).where("missing_since", "<", cutoff);
      if (owner === "movie") {
        const verified = await trx.selectFrom("file_assets as asset")
          .innerJoin("movie_edition_files as link", "link.file_asset_id", "asset.id")
          .select(["asset.id as assetId", "link.edition_id as ownerId"])
          .where("asset.path", "in", chunk).where("asset.missing_since", "is", null).execute();
        if (!verified.length) return 0;
        const result = await trx.deleteFrom("movie_edition_files")
          .where("edition_id", "in", [...new Set(verified.map((row) => row.ownerId))])
          .where("file_asset_id", "not in", [...new Set(verified.map((row) => row.assetId))])
          .where("file_asset_id", "in", longMissing)
          .executeTakeFirst();
        return Number(result.numDeletedRows ?? 0);
      }
      const verified = await trx.selectFrom("file_assets as asset")
        .innerJoin("episode_file_mappings as link", "link.file_asset_id", "asset.id")
        .select(["asset.id as assetId", "link.episode_identity_id as ownerId"])
        .where("asset.path", "in", chunk).where("asset.missing_since", "is", null).execute();
      if (!verified.length) return 0;
      const result = await trx.deleteFrom("episode_file_mappings")
        .where("episode_identity_id", "in", [...new Set(verified.map((row) => row.ownerId))])
        .where("file_asset_id", "not in", [...new Set(verified.map((row) => row.assetId))])
        .where("file_asset_id", "in", longMissing)
        .executeTakeFirst();
      return Number(result.numDeletedRows ?? 0);
    };
    removed += db.isTransaction ? await unlink(db) : await db.transaction().execute(unlink);
  }
  return removed;
}

async function markMissingByPath(db: Db, filePath: string): Promise<number> {
  const existing = await db
    .selectFrom("file_assets")
    .select(["id", "missing_since"])
    .where("path", "=", filePath)
    .executeTakeFirst();
  if (!existing || existing.missing_since != null) return 0;
  await db
    .updateTable("file_assets")
    .set({ missing_since: nowIso(), updated_at: nowIso() })
    .where("id", "=", existing.id)
    .execute();
  return 1;
}

async function linkMovie(
  db: Db,
  identityId: string,
  assetId: string,
  mediarrPath: string,
  assetExisted: boolean,
  file: DonorFile,
  apply: boolean,
  report: ReconcileReport,
  reviewed?: { identityId: string; editionId: string }
): Promise<void> {
  let edition = reviewed
    ? await db.selectFrom("movie_editions").select("id").where("id","=",reviewed.editionId)
        .where("movie_identity_id","=",reviewed.identityId).where("is_default","=",1).executeTakeFirst()
    : await db
    .selectFrom("movie_editions")
    .select(["id"])
    .where("movie_identity_id", "=", identityId)
    .orderBy("is_default", "desc")
    .orderBy("created_at")
    .executeTakeFirst();
  if (!edition) {
    if (reviewed) throw new Error("The reviewed default movie edition changed.");
    const id = randomUUID();
    if (apply) {
      await db
        .insertInto("movie_editions")
        .values({
          id,
          movie_identity_id: identityId,
          name: null,
          is_default: 1,
          created_at: nowIso(),
        })
        .execute();
    }
    edition = { id };
  }
  const linked = assetExisted
    ? await db
        .selectFrom("movie_edition_files")
        .select("file_asset_id")
        .where("edition_id", "=", edition.id)
        .where("file_asset_id", "=", assetId)
        .executeTakeFirst()
    : undefined;
  if (!linked) {
    report.changes.linksCreated++;
    if (apply) {
      const inserted = await db
        .insertInto("movie_edition_files")
        .values({ edition_id: edition.id, file_asset_id: assetId })
        .onConflict((oc) => oc.columns(["edition_id", "file_asset_id"]).doNothing())
        .executeTakeFirst();
      if (reviewed && Number(inserted.numInsertedOrUpdatedRows) !== 1)
        throw new Error("The reviewed movie link was not inserted.");
    }
  }
  if (!reviewed)
    report.changes.representationsFilled += await fillVideoRepresentation(
      db, { domain: "movie", id: identityId, editionId: edition.id }, assetId,
      mediarrPath, file.resolution, apply
    );
}

async function linkEpisodes(
  db: Db,
  seriesIdentityId: string,
  assetId: string,
  mediarrPath: string,
  assetExisted: boolean,
  file: DonorFile,
  apply: boolean,
  report: ReconcileReport,
  unmatched: (reason: string) => void
): Promise<void> {
  const season = file.season ?? 0;
  const numbers = file.episodes ?? [];
  if (numbers.length === 0) {
    report.counts.unmatchedEpisode++;
    unmatched(`donor file carries no episode numbers (season ${season})`);
    return;
  }
  const rows = await db
    .selectFrom("episodes")
    .select(["identity_id", "episode_number"])
    .where("series_identity_id", "=", seriesIdentityId)
    .where("season_number", "=", season)
    .where("episode_number", "in", numbers)
    .execute();
  const byNumber = new Map(rows.map((r) => [r.episode_number, r.identity_id]));
  for (const n of numbers) {
    const episodeId = byNumber.get(n);
    if (!episodeId) {
      report.counts.unmatchedEpisode++;
      unmatched(`Mediarr has no episode S${pad(season)}E${pad(n)}`);
      continue;
    }
    const linked = assetExisted
      ? await db
          .selectFrom("episode_file_mappings")
          .select("file_asset_id")
          .where("episode_identity_id", "=", episodeId)
          .where("file_asset_id", "=", assetId)
          .executeTakeFirst()
      : undefined;
    if (!linked) {
      report.changes.linksCreated++;
      if (apply) {
        await db
          .insertInto("episode_file_mappings")
          .values({ episode_identity_id: episodeId, file_asset_id: assetId })
          .onConflict((oc) => oc.columns(["episode_identity_id", "file_asset_id"]).doNothing())
          .execute();
      }
    }
    report.changes.representationsFilled += await fillVideoRepresentation(
      db, { domain: "series", id: seriesIdentityId, episodeId }, assetId,
      mediarrPath, file.resolution, apply
    );
  }
}

type VideoOwner =
  | { domain: "movie"; id: string; editionId: string }
  | { domain: "series"; id: string; episodeId: string };

type VideoRegistration =
  | { kind: "existing"; id: string }
  | {
      kind: "new";
      slot: Pick<RepresentationSlot, "qualityProfileId" | "rootFolderId"> & {
        slotKey: string;
        monitored: boolean;
      };
    };

async function fillVideoRepresentation(
  db: Db,
  owner: VideoOwner,
  assetId: string,
  filePath: string,
  resolution: number | null,
  apply: boolean
): Promise<number> {
  const target = async (connection: Db): Promise<VideoRegistration | undefined> => {
    const columns = ["id", "slot_key", "status"] as const;
    const slots = await (owner.domain === "movie"
      ? connection.selectFrom("movie_representations").where("edition_id", "=", owner.editionId)
          .select(columns).orderBy("slot_key").execute()
      : connection.selectFrom("episode_representations").where("episode_identity_id", "=", owner.episodeId)
          .select(columns).orderBy("slot_key").execute());
    const item = await connection
      .selectFrom(owner.domain === "movie" ? "movies" : "series")
      .select("representation_profile_id")
      .where("identity_id", "=", owner.id)
      .executeTakeFirst();
    if (!item) return;
    const profiles = new RepresentationProfileRepository(connection);
    const profile = item.representation_profile_id
      ? await profiles.get(item.representation_profile_id)
      : await profiles.defaultFor(owner.domain);
    if (item.representation_profile_id && profile?.domain !== owner.domain) return;
    const configured = profile && profile.slots.length > 1 ? profile : null;
    const slotKey = resolution === 1080 || resolution === 2160 ? `${resolution}p` : null;
    if (configured && !configured.slots.some((slot) => slot.key === slotKey)) return;
    const existing = configured
      ? slots.find((slot) => slot.slot_key === slotKey)
      : pickSlot(slots, resolution);
    const links = owner.domain === "movie" ? "movie_representation_files" : "episode_representation_files";
    const linked = slots.length
      ? await connection.selectFrom(links).select("representation_id")
          .where("representation_id", "in", slots.map((slot) => slot.id))
          .where("file_asset_id", "=", assetId).execute()
      : [];
    if (configured && linked.some((link) => link.representation_id !== existing?.id)) return;
    if (existing)
      return existing.status === "filled" && linked.some((link) => link.representation_id === existing.id)
        ? undefined : { kind: "existing", id: existing.id };
    if (!configured || !slotKey) return;

    try {
      const { slot, roots } = await resolveVideoSlot(connection, owner, configured, slotKey);
      if (!roots.placementRootFolderId) return;
      const root = await connection.selectFrom("root_folders").select("path")
        .where("id", "=", roots.placementRootFolderId).where("domain", "=", owner.domain)
        .executeTakeFirst();
      if (!root || !path.isAbsolute(root.path) || !path.isAbsolute(filePath)) return;
      const relative = path.relative(root.path, filePath);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
      const monitored = owner.domain === "series"
        ? seriesSlotFallback(await readEpisodeSlotMonitoring(connection, [owner.episodeId]), owner.episodeId, slotKey, slot.required)
        : slot.required;
      return { kind: "new", slot: { slotKey, rootFolderId: slot.rootFolderId, qualityProfileId: slot.qualityProfileId, monitored } };
    } catch (error) {
      if (!(error instanceof VideoRootOverrideError)) throw error;
      // Keep the observation in the legacy inventory while the placement is unresolved.
      return;
    }
  };

  if (!(await target(db))) return 0;
  if (!apply) return 1;
  return withRepresentationWrite(db, async (trx) => {
    const selected = await target(trx);
    if (!selected) return 0;
    if (owner.domain === "movie") {
      const repository = new MovieRepresentationRepository(trx);
      const id = selected.kind === "existing" ? selected.id
        : await repository.ensureSlot({ ...selected.slot, editionId: owner.editionId });
      await repository.attachFile(id, assetId);
    } else {
      const repository = new EpisodeRepresentationRepository(trx);
      const id = selected.kind === "existing" ? selected.id
        : await repository.ensureSlot({ ...selected.slot, episodeIdentityId: owner.episodeId });
      await repository.attachFile(id, assetId);
    }
    return 1;
  });
}

/**
 * Lidarr track files: the album is matched by its MusicBrainz release-group alias, the tracks by
 * recording id first and by (disc, track) position second. One file can back several recordings
 * (linked recordings); every carried track gets a mapping to the same asset.
 */
async function linkTracks(
  db: Db,
  artistIdentityId: string,
  assetId: string,
  assetExisted: boolean,
  file: DonorFile,
  apply: boolean,
  report: ReconcileReport,
  unmatched: (reason: string) => void
): Promise<void> {
  const albumMb = file.album?.musicbrainzId ?? null;
  let albumIdentityId: string | null = null;
  if (albumMb) {
    const alias = await db
      .selectFrom("external_aliases")
      .innerJoin("album_groups", "album_groups.identity_id", "external_aliases.identity_id")
      .select("external_aliases.identity_id")
      .where("external_aliases.provider", "=", "musicbrainz")
      .where("external_aliases.namespace", "=", "album")
      .where("external_aliases.value", "=", albumMb)
      .where("album_groups.artist_identity_id", "=", artistIdentityId)
      .executeTakeFirst();
    albumIdentityId = alias?.identity_id ?? null;
  }
  if (!albumIdentityId) {
    report.counts.unmatchedTrack++;
    unmatched(
      `Mediarr has no album "${file.album?.title ?? "?"}" (musicbrainz ${albumMb ?? "unknown"}) for this artist`
    );
    return;
  }
  const edition = await db
    .selectFrom("album_editions")
    .select(["id"])
    .where("album_group_identity_id", "=", albumIdentityId)
    .orderBy("is_default", "desc")
    .executeTakeFirst();
  if (!edition) {
    report.counts.unmatchedTrack++;
    unmatched(`album "${file.album?.title ?? "?"}" has no edition`);
    return;
  }
  const trackRows = await db
    .selectFrom("tracks")
    .select(["id", "recording_external_id", "disc_number", "track_number"])
    .where("album_edition_id", "=", edition.id)
    .execute();
  const targets = new Set<string>();
  for (const rec of file.recordings ?? []) {
    const hit = trackRows.find((t) => t.recording_external_id === rec);
    if (hit) targets.add(hit.id);
  }
  // The scan can have filed this track under another position or edition of the same album. The
  // file is already where it belongs then; a second link would show it as two tracks.
  if (targets.size === 0 && assetExisted) {
    const held = await db
      .selectFrom("track_file_mappings")
      .innerJoin("tracks", "tracks.id", "track_file_mappings.track_id")
      .innerJoin("album_editions", "album_editions.id", "tracks.album_edition_id")
      .select("tracks.id")
      .where("track_file_mappings.file_asset_id", "=", assetId)
      .where("album_editions.album_group_identity_id", "=", albumIdentityId)
      .executeTakeFirst();
    if (held) return;
  }
  if (targets.size === 0) {
    for (const pos of file.trackNumbers ?? []) {
      const hit = trackRows.find((t) => t.disc_number === pos.disc && t.track_number === pos.track);
      if (hit) targets.add(hit.id);
    }
  }
  if (targets.size === 0) {
    report.counts.unmatchedTrack++;
    unmatched(
      `no track in "${file.album?.title ?? "?"}" matches recordings [${(file.recordings ?? []).join(", ")}] or positions [${(file.trackNumbers ?? []).map((p) => `${p.disc}.${p.track}`).join(", ")}]`
    );
    return;
  }
  for (const trackId of targets) {
    const linked = assetExisted
      ? await db
          .selectFrom("track_file_mappings")
          .select("file_asset_id")
          .where("track_id", "=", trackId)
          .where("file_asset_id", "=", assetId)
          .executeTakeFirst()
      : undefined;
    if (!linked) {
      report.changes.linksCreated++;
      if (apply) {
        await db
          .insertInto("track_file_mappings")
          .values({ track_id: trackId, file_asset_id: assetId })
          .onConflict((oc) => oc.columns(["track_id", "file_asset_id"]).doNothing())
          .execute();
      }
    }
  }
}

/**
 * Which realized slot a file fills: the explicit default slot when present, otherwise the single
 * slot, otherwise the HD/UHD slot matching the donor's resolution (2160p → "2160p", else "1080p").
 * Ambiguity returns null — a slot is never guessed.
 */
function pickSlot<T extends { slot_key: string }>(slots: T[], resolution: number | null): T | null {
  if (slots.length === 0) return null;
  const explicit = slots.find((s) => s.slot_key === "default");
  if (explicit) return explicit;
  if (slots.length === 1) return slots[0]!;
  const wanted = resolution != null && resolution >= 2160 ? "2160p" : "1080p";
  return slots.find((s) => s.slot_key === wanted) ?? null;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function normalizeMappings(mappings: PathMapping[]): PathMapping[] {
  return mappings
    .map((m) => ({ from: trimSlash(m.from), to: trimSlash(m.to) }))
    .filter((m) => m.from.length > 0)
    .sort((a, b) => b.from.length - a.from.length); // longest prefix wins
}

/** Maps a donor path onto Mediarr's filesystem view; identity when no prefix matches. */
export function mapPath(donorPath: string, mappings: PathMapping[]): string {
  const normalized = donorPath.replace(/\\/g, "/");
  for (const m of mappings) {
    if (normalized === m.from || normalized.startsWith(`${m.from}/`)) {
      return `${m.to}${normalized.slice(m.from.length)}`;
    }
  }
  return normalized;
}

function trimSlash(p: string): string {
  const n = p.replace(/\\/g, "/").trim();
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** "8048 kbps" → 8048000; "320" → 320; anything else → null (Lidarr reports audio bitrate as text). */
function numLoose(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const m = /^\s*([\d.]+)\s*(k)?(bps)?/i.exec(v);
  if (!m) return null;
  const n = Number.parseFloat(m[1]!);
  if (!Number.isFinite(n)) return null;
  return m[2] ? Math.round(n * 1000) : n;
}

function qualityName(quality: unknown): string | null {
  const q = (quality as { quality?: { name?: unknown } } | undefined)?.quality;
  return str(q?.name);
}

function qualityResolution(quality: unknown): number | null {
  const q = (quality as { quality?: { resolution?: unknown } } | undefined)?.quality;
  return num(q?.resolution);
}

function languageNames(languages: unknown): string[] {
  if (!Array.isArray(languages)) return [];
  return languages
    .map((l) => str((l as { name?: unknown })?.name))
    .filter((n): n is string => n != null);
}

/** Tolerant projection of a Servarr `mediaInfo` block onto Mediarr's technical media-info shape. */
export function donorMediaInfo(file: Record<string, unknown>, app: string): DonorMediaInfo | null {
  const mi = file.mediaInfo as Record<string, unknown> | undefined;
  const filePath = str(file.path) ?? str(file.relativePath) ?? "";
  const ext = path.posix.extname(filePath).replace(/^\./, "").toLowerCase() || null;
  if (!mi) return null;
  const [w, h] = (str(mi.resolution) ?? "").split("x").map((n) => Number.parseInt(n, 10));
  const audioLanguages = splitList(mi.audioLanguages);
  const subtitles = splitList(mi.subtitles);
  const hdr = str(mi.videoDynamicRangeType) ?? str(mi.videoDynamicRange);
  const videoBitrate = num(mi.videoBitrate);
  const audioBitrate = num(mi.audioBitrate) ?? numLoose(mi.audioBitRate);
  const hasVideo =
    Boolean(str(mi.videoCodec)) ||
    Number.isFinite(w) ||
    app === "radarr" ||
    app === "sonarr" ||
    ["mkv", "mp4", "avi", "m4v", "ts", "webm", "mov", "wmv"].includes(ext ?? "");
  const knownAudioOnly =
    !hasVideo &&
    (app === "lidarr" ||
      ["flac", "mp3", "m4a", "m4b", "aac", "opus", "ogg", "wav"].includes(ext ?? ""));
  const bitrateComplete =
    audioBitrate != null &&
    audioBitrate > 0 &&
    (hasVideo ? videoBitrate != null && videoBitrate > 0 : knownAudioOnly);

  return {
    container: ext,
    durationSeconds: parseRunTime(mi.runTime),
    video:
      str(mi.videoCodec) || Number.isFinite(w)
        ? {
            codec: str(mi.videoCodec),
            width: Number.isFinite(w) ? w! : null,
            height: Number.isFinite(h) ? h! : null,
            hdrFormats: hdr && !/^sdr$/i.test(hdr) ? [hdr] : [],
            bitDepth: num(mi.videoBitDepth),
          }
        : null,
    audio: str(mi.audioCodec)
      ? [
          {
            codec: str(mi.audioCodec)!,
            channels: num(mi.audioChannels),
            language: audioLanguages[0] ?? null,
          },
        ]
      : [],
    subtitles: subtitles.map((language) => ({ language, forced: false, hearingImpaired: false })),
    bitrate: bitrateComplete ? audioBitrate! + (hasVideo ? videoBitrate! : 0) : null,
    bitrateCompleteness: bitrateComplete ? "complete" : "incomplete",
    analyzedAt: nowIso(),
    source: `donor:${app}`,
  };
}

function splitList(v: unknown): string[] {
  const s = str(v);
  if (!s) return [];
  return s
    .split(/[\/,]/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

function parseRunTime(v: unknown): number | null {
  const s = str(v);
  if (!s) return null;
  const parts = s.split(":").map((p) => Number.parseFloat(p));
  if (parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}
