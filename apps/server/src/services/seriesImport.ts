import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { Db } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";
import { JobDeferredError, type JobContext } from "@mediarr/jobs";
import { CredentialMissingError, type TmdbProvider, type TmdbSearchHit } from "@mediarr/metadata";
import { parseRelease } from "@mediarr/release-engine";
import { sourceContentSnapshot, statIdentity } from "@mediarr/storage";
import { containPath, discover, type RegisteredRoot } from "@mediarr/workbench";
import { discoveryCursorKey } from "./discoveryCursorKey.js";
import {
  canRegisterExistingVideoFile,
  registerExistingVideoFile,
  videoReviewRevision,
  type VideoSlotSnapshot,
} from "./videoExistingRegistration.js";

/**
 * Series library import (owner decision 2026-12-16): Mediarr takes over a Sonarr-style show folder
 * that has no NFO files, `<series root>/Friends (1994)/Season 01/Friends.S01E01.1080p.mkv`. The show
 * folder is matched on TMDB, the series is added through the ordinary Add Series path, and each
 * episode file is registered IN PLACE through the canonical existing-file registration (ownership
 * graph, content hash and context revision fences). No media byte is moved or rewritten.
 */

export const SERIES_IMPORT_JOB = "library.import-series-folder";
const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov"];
/** How long a preview waits for the series' episode sync before it gives up. */
export const SERIES_IMPORT_EPISODE_WAIT_MS = 10 * 60_000;
const SERIES_IMPORT_DEFER_MS = 15_000;
const MAX_FILES = 2000;

export class SeriesImportError extends Error {
  override name = "SeriesImportError";
}

// ---------------------------------------------------------------------------------------------
// Folder name guess and TMDB suggestion
// ---------------------------------------------------------------------------------------------

export interface SeriesFolderGuess {
  title: string;
  year: number | null;
  tmdbId: string | null;
  tvdbId: string | null;
  imdbId: string | null;
}

const TMDB_TAG = /[[{(]\s*tmdb(?:id)?[-=: ]\s*([1-9][0-9]{0,11})\s*[\]})]/i;
const TVDB_TAG = /[[{(]\s*tvdb(?:id)?[-=: ]\s*([1-9][0-9]{0,11})\s*[\]})]/i;
const IMDB_TAG = /\b(tt[0-9]{7,10})\b/i;
const ANY_TAG = /[[{(]\s*(?:tmdb|imdb|tvdb)(?:id)?[-=: ][^\]})]*[\]})]/gi;
const TITLE_YEAR = /^(.*?)[\s._-]*\(((?:18|19|20|21)[0-9]{2})\)/;

function clean(title: string): string {
  return title.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
}

/** The title, year and explicit ids a show folder's name states (its last path segment). */
export function guessSeriesFromFolder(folder: string): SeriesFolderGuess {
  const name = folder.split(/[\\/]/).filter(Boolean).pop() ?? "";
  const tmdbId = TMDB_TAG.exec(name)?.[1] ?? null;
  const tvdbId = TVDB_TAG.exec(name)?.[1] ?? null;
  const imdbId = IMDB_TAG.exec(name)?.[1]?.toLowerCase() ?? null;
  const bare = name.replace(ANY_TAG, " ").replace(IMDB_TAG, " ").trim();
  const plain = TITLE_YEAR.exec(bare);
  if (plain && clean(plain[1]!))
    return { title: clean(plain[1]!), year: Number(plain[2]), tmdbId, tvdbId, imdbId };
  const parsed = parseRelease(bare);
  return { title: clean(parsed.title) || clean(bare), year: parsed.year, tmdbId, tvdbId, imdbId };
}

export interface SeriesImportMatch {
  tmdbId: string;
  title: string;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  /** The series already in the library under this TMDB (or the folder's TVDB) id. */
  librarySeriesId: string | null;
  /** That series' versions (slots), so files can be imported into one of them. */
  librarySlots: { key: string; label: string }[] | null;
}

export interface SeriesImportSuggestion {
  guess: { title: string; year: number | null };
  /** The folder name carries an explicit TMDB, TVDB or IMDb id; its match is the answer. */
  tagged: boolean;
  tmdbConfigured: boolean;
  matches: SeriesImportMatch[];
}

type TmdbSeriesSearch = Pick<TmdbProvider, "searchSeries" | "lookupExternal">;

async function seriesOwnedBy(db: Db, provider: "tmdb" | "tvdb", values: string[]) {
  if (values.length === 0) return new Map<string, string>();
  const rows = await db
    .selectFrom("external_aliases")
    .innerJoin("series", "series.identity_id", "external_aliases.identity_id")
    .select(["external_aliases.value as value", "series.identity_id as seriesId"])
    .where("external_aliases.provider", "=", provider)
    .where("external_aliases.namespace", "=", "series")
    .where("external_aliases.value", "in", values)
    .execute();
  return new Map(rows.map((row) => [row.value, row.seriesId]));
}

/** The versions (slots) of the profile a series uses; the default Series profile when it has none. */
export async function seriesSlots(
  db: Db,
  seriesIdentityId: string
): Promise<{ key: string; label: string }[]> {
  const series = await db
    .selectFrom("series")
    .select("representation_profile_id")
    .where("identity_id", "=", seriesIdentityId)
    .executeTakeFirst();
  if (!series) return [];
  return profileSlots(db, series.representation_profile_id);
}

export async function profileSlots(
  db: Db,
  profileId: string | null
): Promise<{ key: string; label: string }[]> {
  const profile = await db
    .selectFrom("representation_profiles")
    .select("slots")
    .where("domain", "=", "series")
    .$call((query) =>
      profileId ? query.where("id", "=", profileId) : query.where("is_default", "=", 1)
    )
    .executeTakeFirst();
  try {
    return (JSON.parse(profile?.slots ?? "[]") as { key?: unknown; label?: unknown }[])
      .filter((slot): slot is { key: string; label?: unknown } => typeof slot.key === "string")
      .map((slot) => ({ key: slot.key, label: typeof slot.label === "string" ? slot.label : "" }));
  } catch {
    return [];
  }
}

export async function suggestSeriesForFolder(
  db: Db,
  tmdb: TmdbSeriesSearch,
  input: { folder: string; q?: string | undefined; year?: number | undefined }
): Promise<SeriesImportSuggestion> {
  const guess = guessSeriesFromFolder(input.folder);
  const tagged = input.q === undefined && Boolean(guess.tmdbId ?? guess.tvdbId ?? guess.imdbId);
  let hits: TmdbSearchHit[] = [];
  let viaTvdb = false;
  try {
    if (tagged && guess.tmdbId)
      hits = await tmdb.lookupExternal(
        { provider: "tmdb", id: guess.tmdbId, kind: "tv" },
        "series"
      );
    if (tagged && hits.length === 0 && guess.tvdbId) {
      hits = await tmdb.lookupExternal({ provider: "tvdb", id: guess.tvdbId }, "series");
      viaTvdb = hits.length > 0;
    }
    if (tagged && hits.length === 0 && guess.imdbId)
      hits = await tmdb.lookupExternal({ provider: "imdb", id: guess.imdbId }, "series");
    const query = input.q ?? guess.title;
    const year = input.q !== undefined ? (input.year ?? null) : guess.year;
    if (hits.length === 0 && query) {
      hits = await tmdb.searchSeries(query, year);
      // A wrong year in a folder name is common; fall back to the title alone.
      if (hits.length === 0 && year !== null) hits = await tmdb.searchSeries(query, null);
    }
  } catch (error) {
    if (error instanceof CredentialMissingError)
      return {
        guess: { title: guess.title, year: guess.year },
        tagged,
        tmdbConfigured: false,
        matches: [],
      };
    throw error;
  }
  const top = hits.slice(0, 8);
  const byTmdb = await seriesOwnedBy(
    db,
    "tmdb",
    top.map((hit) => hit.tmdbId)
  );
  const byTvdb =
    viaTvdb && guess.tvdbId ? await seriesOwnedBy(db, "tvdb", [guess.tvdbId]) : new Map();
  const owned = top.map(
    (hit) => byTmdb.get(hit.tmdbId) ?? (guess.tvdbId ? (byTvdb.get(guess.tvdbId) ?? null) : null)
  );
  const slots = new Map<string, { key: string; label: string }[]>();
  for (const seriesId of new Set(owned.filter((id): id is string => id !== null)))
    slots.set(seriesId, await seriesSlots(db, seriesId));
  return {
    guess: { title: guess.title, year: guess.year },
    tagged,
    tmdbConfigured: true,
    matches: top.map((hit, index) => ({
      tmdbId: hit.tmdbId,
      title: hit.title,
      year: hit.year,
      overview: hit.overview ? hit.overview.slice(0, 280) : null,
      posterUrl: hit.posterUrl,
      librarySeriesId: owned[index] ?? null,
      librarySlots: owned[index] ? (slots.get(owned[index]) ?? []) : null,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Roots, folders and the show folder listing
// ---------------------------------------------------------------------------------------------

export function seriesImportRoot(roots: RegisteredRoot[], rootId: string): RegisteredRoot {
  const root = roots.find(
    (candidate) =>
      candidate.id === rootId &&
      candidate.kind === "library" &&
      (candidate.domain === "series" || candidate.domain === "episode")
  );
  if (!root) throw new SeriesImportError("Select a registered Series library root.");
  return root;
}

/** A show folder relative to its root, normalised to forward slashes; never `..` or absolute. */
export function normaliseImportFolder(folder: string): string {
  const segments = folder.split(/[\\/]/).filter(Boolean);
  if (
    segments.length === 0 ||
    segments.length > 8 ||
    /^[a-zA-Z]:$/.test(segments[0]!) ||
    folder.startsWith("/") ||
    folder.startsWith("\\") ||
    segments.some((segment) => segment === "." || segment === ".." || segment.includes("\0"))
  )
    throw new SeriesImportError("Choose a show folder inside the Series root.");
  return segments.join("/");
}

export async function containImportFolder(root: RegisteredRoot, folder: string) {
  const relative = normaliseImportFolder(folder);
  try {
    const contained = await containPath(path.join(root.path, ...relative.split("/")), [root]);
    return { relative, absolute: contained.absolutePath };
  } catch {
    throw new SeriesImportError("The show folder is not inside the Series root any more.");
  }
}

async function discoverVideo(db: Db, root: RegisteredRoot, start: string, signal?: AbortSignal) {
  const files: { path: string; relativePath: string }[] = [];
  let cursor: string | null = null;
  let truncated = false;
  for (let page = 0; page < 20; page++) {
    signal?.throwIfAborted();
    const result = await discover(start, cursor, {
      roots: [root],
      limit: 1000,
      maxEntries: 20_000,
      extensions: VIDEO_EXTENSIONS,
      cursorKey: () => discoveryCursorKey(db),
      ...(signal ? { signal } : {}),
    });
    for (const file of result.files)
      files.push({ path: file.path, relativePath: file.relativePath });
    cursor = result.cursor;
    if (!cursor) {
      truncated = result.truncated;
      break;
    }
    if (files.length >= MAX_FILES || page === 19) {
      truncated = true;
      break;
    }
  }
  return { files: files.slice(0, MAX_FILES), truncated: truncated || files.length > MAX_FILES };
}

async function registeredPaths(db: Db, paths: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (let index = 0; index < paths.length; index += 400) {
    const chunk = paths.slice(index, index + 400);
    if (chunk.length === 0) continue;
    const rows = await db
      .selectFrom("file_assets")
      .select("path")
      .where("path", "in", chunk)
      .execute();
    for (const row of rows) known.add(row.path);
  }
  return known;
}

export interface SeriesImportFolder {
  /** Relative to the root; never an absolute host path. */
  folder: string;
  videoFiles: number;
  registered: number;
  guess: { title: string; year: number | null };
}

/** Show folders under a Series root that hold video files Mediarr has not registered yet. */
export async function listSeriesImportFolders(
  db: Db,
  root: RegisteredRoot
): Promise<{ folders: SeriesImportFolder[]; truncated: boolean }> {
  const { files, truncated } = await discoverVideo(db, root, root.path);
  const known = await registeredPaths(
    db,
    files.map((file) => file.path)
  );
  const byFolder = new Map<string, { videoFiles: number; registered: number }>();
  for (const file of files) {
    const segments = file.relativePath.split("/");
    if (segments.length < 2) continue; // a loose file at the root is not a show folder
    const entry = byFolder.get(segments[0]!) ?? { videoFiles: 0, registered: 0 };
    entry.videoFiles++;
    if (known.has(file.path)) entry.registered++;
    byFolder.set(segments[0]!, entry);
  }
  const folders = [...byFolder.entries()]
    .filter(([, entry]) => entry.registered < entry.videoFiles)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, entry]) => {
      const guess = guessSeriesFromFolder(folder);
      return { folder, ...entry, guess: { title: guess.title, year: guess.year } };
    });
  return { folders, truncated };
}

// ---------------------------------------------------------------------------------------------
// The durable import job: preview, then apply only what the preview approved
// ---------------------------------------------------------------------------------------------

export const seriesImportJobPayloadSchema = z
  .object({
    rootId: z.string().min(1).max(160),
    folder: z.string().min(1).max(1024),
    seriesIdentityId: z.string().min(1).max(200),
    slotKey: z.string().regex(/^[\w.-]{1,64}$/),
    mode: z.enum(["preview", "apply"]),
    previewReportId: z.string().uuid().optional(),
  })
  .strict()
  .refine((payload) => (payload.mode === "apply") === Boolean(payload.previewReportId), {
    message: "An apply names the preview report it applies; a preview names none",
  });
export type SeriesImportJobPayload = z.infer<typeof seriesImportJobPayloadSchema>;

export type SeriesImportHoldReason =
  | "no-episode-number"
  | "multi-episode"
  | "several-seasons"
  | "no-season-number"
  | "no-episode"
  | "ambiguous-episode"
  | "duplicate-episode"
  | "slot-unavailable"
  | "episode-has-file"
  | "cannot-register"
  | "unreadable";

export interface SeriesImportPreviewFile {
  /** Relative to the show folder. */
  relativePath: string;
  season: number | null;
  episode: number | null;
  episodeIdentityId: string | null;
  status: "ready" | "held" | "registered";
  reason: SeriesImportHoldReason | null;
  detail: string | null;
  contextRevision: string | null;
  sha256: string | null;
}

export interface SeriesImportPreviewReport {
  version: 1;
  mode: "preview";
  rootId: string;
  folder: string;
  seriesIdentityId: string;
  slotKey: string;
  examined: number;
  ready: number;
  held: number;
  registered: number;
  truncated: boolean;
  files: SeriesImportPreviewFile[];
}

export type SeriesImportOutcome = "registered" | "already-registered" | "changed" | "refused";

export interface SeriesImportApplyReport {
  version: 1;
  mode: "apply";
  rootId: string;
  folder: string;
  seriesIdentityId: string;
  slotKey: string;
  previewReportId: string;
  registered: number;
  alreadyRegistered: number;
  refused: number;
  mediaBytesMutated: false;
  files: {
    relativePath: string;
    season: number | null;
    episode: number | null;
    outcome: SeriesImportOutcome;
    detail: string | null;
  }[];
}

export interface SeriesImportDeps {
  db: Db;
  roots: () => RegisteredRoot[];
  orchestrator: {
    episodeSlotTarget(input: {
      episodeId: string;
      slotKey: string;
      sourcePath: string;
      readOnly?: boolean;
    }): Promise<VideoSlotSnapshot>;
    readLocalVideoSlotTarget(
      connection: Db,
      input: {
        domain: "movie" | "episode";
        identityId: string;
        slotKey: string;
        sourcePath: string;
      }
    ): Promise<VideoSlotSnapshot>;
  };
  /** Must authorize through the runtime's `workbench.video.register` DB_MUTATE gate. */
  authorizeRegistration: (trx: Db) => Promise<EffectCapability | null>;
  now?: () => number;
}

/** The season and single episode a file states, or why it cannot be mapped to one episode. */
export function episodeOfFile(
  relativePath: string
):
  | { ok: true; season: number; episode: number }
  | { ok: false; reason: SeriesImportHoldReason; season: number | null; episode: number | null } {
  const segments = relativePath.split("/");
  const parsed = parseRelease(segments[segments.length - 1]!);
  const seasons = [...new Set(parsed.seasons)];
  const episodes = [...new Set(parsed.episodes)];
  if (episodes.length === 0)
    return { ok: false, reason: "no-episode-number", season: seasons[0] ?? null, episode: null };
  if (episodes.length > 1)
    return { ok: false, reason: "multi-episode", season: seasons[0] ?? null, episode: null };
  if (seasons.length > 1)
    return { ok: false, reason: "several-seasons", season: null, episode: episodes[0]! };
  let season = seasons[0];
  if (season === undefined) {
    // "Season 01" / "Specials" folder above a file that names only its episode
    for (const segment of segments.slice(0, -1).reverse()) {
      const folder = /^season[\s._-]*([0-9]{1,3})$/i.exec(segment.trim());
      if (folder) {
        season = Number(folder[1]);
        break;
      }
      if (/^specials$/i.test(segment.trim())) {
        season = 0;
        break;
      }
    }
  }
  if (season === undefined)
    return { ok: false, reason: "no-season-number", season: null, episode: episodes[0]! };
  return { ok: true, season, episode: episodes[0]! };
}

/** Already bound to this episode: the same path, or the same physical file under another spelling. */
async function isRegisteredTo(db: Db, sourcePath: string, episodeId: string): Promise<boolean> {
  const identity = await statIdentity(sourcePath).catch(() => null);
  return Boolean(
    await db
      .selectFrom("file_assets")
      .innerJoin("episode_file_mappings", "episode_file_mappings.file_asset_id", "file_assets.id")
      .select("file_assets.id")
      .where((eb) =>
        identity
          ? eb.or([
              eb("file_assets.path", "=", path.resolve(sourcePath)),
              eb.and([
                eb("file_assets.device_id", "=", identity.deviceId),
                eb("file_assets.inode", "=", identity.inode),
              ]),
            ])
          : eb("file_assets.path", "=", path.resolve(sourcePath))
      )
      .where("episode_file_mappings.episode_identity_id", "=", episodeId)
      .executeTakeFirst()
  );
}

async function waitForEpisodes(deps: SeriesImportDeps, ctx: JobContext, seriesId: string) {
  const { db } = deps;
  const syncing = await db
    .selectFrom("jobs")
    .select("id")
    .where("type", "=", "series.sync-episodes")
    .where("resource_ref", "=", `series:${seriesId}`)
    .where("status", "in", ["queued", "running"])
    .executeTakeFirst();
  const episodes = await db
    .selectFrom("episodes")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("series_identity_id", "=", seriesId)
    .executeTakeFirstOrThrow();
  if (!syncing && Number(episodes.n) > 0) return;
  const job = await db
    .selectFrom("jobs")
    .select("queued_at")
    .where("id", "=", ctx.jobId)
    .executeTakeFirst();
  const now = deps.now?.() ?? Date.now();
  const queuedAt = job ? Date.parse(job.queued_at) : now;
  if (syncing && now - queuedAt < SERIES_IMPORT_EPISODE_WAIT_MS)
    throw new JobDeferredError(
      new Date(now + SERIES_IMPORT_DEFER_MS).toISOString(),
      "Waiting for the series' episodes to load from TMDB"
    );
  throw new SeriesImportError(
    "Episodes not loaded yet: the series has no episodes from TMDB. Retry the preview once the series shows its episodes."
  );
}

async function previewSeriesImport(
  deps: SeriesImportDeps,
  ctx: JobContext,
  payload: SeriesImportJobPayload
): Promise<SeriesImportPreviewReport> {
  const { db } = deps;
  const root = seriesImportRoot(deps.roots(), payload.rootId);
  const folder = await containImportFolder(root, payload.folder);
  const series = await db
    .selectFrom("series")
    .select("identity_id")
    .where("identity_id", "=", payload.seriesIdentityId)
    .executeTakeFirst();
  if (!series) throw new SeriesImportError("The series is no longer in the library.");
  await waitForEpisodes(deps, ctx, payload.seriesIdentityId);
  await ctx.setPhase("discover");
  const { files, truncated } = await discoverVideo(db, root, folder.absolute, ctx.signal);
  const episodeRows = await db
    .selectFrom("episodes")
    .select(["identity_id", "season_number", "episode_number"])
    .where("series_identity_id", "=", payload.seriesIdentityId)
    .execute();
  const episodesAt = new Map<string, string[]>();
  for (const row of episodeRows) {
    const key = `${row.season_number}:${row.episode_number}`;
    episodesAt.set(key, [...(episodesAt.get(key) ?? []), row.identity_id]);
  }
  const report: SeriesImportPreviewReport = {
    version: 1,
    mode: "preview",
    rootId: root.id,
    folder: folder.relative,
    seriesIdentityId: payload.seriesIdentityId,
    slotKey: payload.slotKey,
    examined: files.length,
    ready: 0,
    held: 0,
    registered: 0,
    truncated,
    files: [],
  };
  const sorted = [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const mapped: { file: (typeof files)[number]; entry: SeriesImportPreviewFile }[] = [];
  for (const file of sorted) {
    const parsed = episodeOfFile(file.relativePath);
    const entry: SeriesImportPreviewFile = {
      relativePath: file.relativePath,
      season: parsed.season,
      episode: parsed.episode,
      episodeIdentityId: null,
      status: "held",
      reason: null,
      detail: null,
      contextRevision: null,
      sha256: null,
    };
    report.files.push(entry);
    if (!parsed.ok) {
      entry.reason = parsed.reason;
      continue;
    }
    const candidates = episodesAt.get(`${parsed.season}:${parsed.episode}`) ?? [];
    if (candidates.length !== 1) {
      entry.reason = candidates.length === 0 ? "no-episode" : "ambiguous-episode";
      continue;
    }
    entry.episodeIdentityId = candidates[0]!;
    mapped.push({ file, entry });
  }
  // Two files for one episode: neither is guessed at; the operator decides.
  const perEpisode = new Map<string, number>();
  for (const { entry } of mapped)
    perEpisode.set(entry.episodeIdentityId!, (perEpisode.get(entry.episodeIdentityId!) ?? 0) + 1);
  await ctx.setPhase("verify");
  let done = 0;
  for (const { file, entry } of mapped) {
    ctx.signal.throwIfAborted();
    await ctx.setProgress(done++, mapped.length, "files", "verify");
    const episodeId = entry.episodeIdentityId!;
    if (await isRegisteredTo(db, file.path, episodeId)) {
      entry.status = "registered";
      continue;
    }
    if ((perEpisode.get(episodeId) ?? 0) > 1) {
      entry.reason = "duplicate-episode";
      continue;
    }
    try {
      const target = await deps.orchestrator.episodeSlotTarget({
        episodeId,
        slotKey: payload.slotKey,
        sourcePath: file.path,
        readOnly: true,
      });
      if (!target.ok) {
        entry.reason = "slot-unavailable";
        entry.detail = target.reason.slice(0, 200);
        continue;
      }
      if (target.filled) {
        entry.reason = "episode-has-file";
        continue;
      }
      if (!(await canRegisterExistingVideoFile(db, deps.roots(), file.path, target))) {
        entry.reason = "cannot-register";
        continue;
      }
      entry.contextRevision = await videoReviewRevision(file.path, target.contextRevision);
      entry.sha256 = (await sourceContentSnapshot(file.path, undefined, ctx.signal)).sha256;
      entry.status = "ready";
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      entry.reason = "unreadable";
      entry.detail = error instanceof Error ? error.message.slice(0, 200) : null;
    }
  }
  await ctx.setProgress(mapped.length, mapped.length, "files", "verify");
  for (const entry of report.files) {
    if (entry.status === "ready") report.ready++;
    else if (entry.status === "registered") report.registered++;
    else report.held++;
  }
  return report;
}

/** The preview report an apply names: a finished preview of this same folder, series and slot. */
export async function readSeriesImportPreview(
  db: Db,
  previewReportId: string
): Promise<{ payload: SeriesImportJobPayload; report: SeriesImportPreviewReport } | null> {
  const job = await db
    .selectFrom("jobs")
    .select(["payload", "result", "status"])
    .where("id", "=", previewReportId)
    .where("type", "=", SERIES_IMPORT_JOB)
    .executeTakeFirst();
  if (!job || job.status !== "succeeded" || !job.result) return null;
  const payload = seriesImportJobPayloadSchema.safeParse(JSON.parse(job.payload));
  if (!payload.success || payload.data.mode !== "preview") return null;
  const report = JSON.parse(job.result) as SeriesImportPreviewReport;
  if (report.mode !== "preview" || report.version !== 1) return null;
  return { payload: payload.data, report };
}

async function applySeriesImport(
  deps: SeriesImportDeps,
  ctx: JobContext,
  payload: SeriesImportJobPayload
): Promise<SeriesImportApplyReport> {
  const { db } = deps;
  const preview = await readSeriesImportPreview(db, payload.previewReportId!);
  if (!preview) throw new SeriesImportError("The preview report is missing or did not finish.");
  const root = seriesImportRoot(deps.roots(), payload.rootId);
  const folder = await containImportFolder(root, payload.folder);
  if (
    preview.report.rootId !== root.id ||
    preview.report.folder !== folder.relative ||
    preview.report.seriesIdentityId !== payload.seriesIdentityId ||
    preview.report.slotKey !== payload.slotKey
  )
    throw new SeriesImportError("The preview report belongs to another folder, series or version.");
  const report: SeriesImportApplyReport = {
    version: 1,
    mode: "apply",
    rootId: root.id,
    folder: folder.relative,
    seriesIdentityId: payload.seriesIdentityId,
    slotKey: payload.slotKey,
    previewReportId: payload.previewReportId!,
    registered: 0,
    alreadyRegistered: 0,
    refused: 0,
    mediaBytesMutated: false,
    files: [],
  };
  const approved = preview.report.files.filter(
    (file) =>
      file.status === "ready" && file.episodeIdentityId && file.sha256 && file.contextRevision
  );
  let done = 0;
  for (const file of approved) {
    ctx.signal.throwIfAborted();
    await ctx.setProgress(done++, approved.length, "files", "register");
    const outcome: SeriesImportApplyReport["files"][number] = {
      relativePath: file.relativePath,
      season: file.season,
      episode: file.episode,
      outcome: "refused",
      detail: null,
    };
    report.files.push(outcome);
    const episodeId = file.episodeIdentityId!;
    let sourcePath: string;
    try {
      sourcePath = (
        await containPath(path.join(folder.absolute, ...file.relativePath.split("/")), [root])
      ).absolutePath;
    } catch {
      outcome.detail = "The file is no longer inside the show folder.";
      continue;
    }
    if (await isRegisteredTo(db, sourcePath, episodeId)) {
      outcome.outcome = "already-registered";
      continue;
    }
    try {
      const target = await deps.orchestrator.episodeSlotTarget({
        episodeId,
        slotKey: payload.slotKey,
        sourcePath,
        readOnly: true,
      });
      if (!target.ok) {
        outcome.detail = target.reason.slice(0, 200);
        continue;
      }
      if (
        (await videoReviewRevision(sourcePath, target.contextRevision)) !== file.contextRevision
      ) {
        outcome.outcome = "changed";
        continue;
      }
      await registerExistingVideoFile(
        db,
        {
          domain: "episode",
          identityId: episodeId,
          slotKey: payload.slotKey,
          sourcePath,
          expectedSourceContentSha256: file.sha256!,
          expectedContextRevision: file.contextRevision!,
          correlationId: `series-import:${ctx.jobId}`,
        },
        {
          roots: deps.roots,
          resolve: (connection) =>
            deps.orchestrator.readLocalVideoSlotTarget(connection, {
              domain: "episode",
              identityId: episodeId,
              slotKey: payload.slotKey,
              sourcePath,
            }),
          authorize: (trx) => deps.authorizeRegistration(trx),
          verify: async () =>
            !ctx.signal.aborted &&
            (await containPath(sourcePath, [root]).then(
              () => true,
              () => false
            )),
        }
      );
      outcome.outcome = "registered";
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const message = error instanceof Error ? error.message : "";
      // The registration fence refuses a file whose bytes or context changed since review.
      outcome.outcome = /changed/i.test(message) ? "changed" : "refused";
      outcome.detail = message.slice(0, 200) || null;
    }
  }
  await ctx.setProgress(approved.length, approved.length, "files", "register");
  for (const file of report.files) {
    if (file.outcome === "registered") report.registered++;
    else if (file.outcome === "already-registered") report.alreadyRegistered++;
    else report.refused++;
  }
  return report;
}

/** The `library.import-series-folder` job handler. */
export async function runSeriesFolderImport(
  deps: SeriesImportDeps,
  ctx: JobContext
): Promise<SeriesImportPreviewReport | SeriesImportApplyReport> {
  const payload = seriesImportJobPayloadSchema.parse(ctx.payload);
  return payload.mode === "preview"
    ? previewSeriesImport(deps, ctx, payload)
    : applySeriesImport(deps, ctx, payload);
}

/** Queue one preview or apply. Equal active requests share one job. */
export async function enqueueSeriesImport(
  engine: {
    enqueueWithOutcome(
      type: string,
      payload: unknown,
      options: {
        idempotencyKey?: string;
        resourceRef?: string;
        maxAttempts?: number;
        correlationId?: string;
      }
    ): Promise<{ id: string; disposition: "queued" | "reused" }>;
  },
  payload: SeriesImportJobPayload,
  correlationId: string
) {
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        payload.mode,
        payload.rootId,
        normaliseImportFolder(payload.folder),
        payload.seriesIdentityId,
        payload.slotKey,
        payload.previewReportId ?? null,
      ])
    )
    .digest("hex");
  return engine.enqueueWithOutcome(
    SERIES_IMPORT_JOB,
    { ...payload, folder: normaliseImportFolder(payload.folder) },
    {
      idempotencyKey: `series-import:${key}`,
      resourceRef: `series:${payload.seriesIdentityId}`,
      // A preview that finds no episodes says so; retrying cannot change that by itself.
      maxAttempts: 1,
      correlationId,
    }
  );
}
