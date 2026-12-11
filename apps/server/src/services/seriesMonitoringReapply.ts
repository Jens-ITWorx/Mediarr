import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  RECENT_EPISODE_DAYS,
  reapplySeriesMonitorModeSchema,
  seriesSpecialsMonitoringSchema,
  type StoredSeriesMonitorMode,
} from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import {
  withRepresentationWrite,
  bumpSeriesSlotMonitoringRevisions,
  recordEpisodeMonitorOrigin,
} from "@mediarr/domain";

/**
 * Reviewed bulk monitoring reapplication (master TODO 271, ledger #269 G4/G5). Saving a Series
 * monitor preference never touches existing flags; this applies a mode to the current episodes on
 * purpose: the review lists exactly which episode and season flags change, and the apply refuses
 * if anything changed since. Specials (season 0) change only when the specials toggle says so
 * (Sonarr's Monitor/Unmonitor Specials). Files are never touched.
 */
export type ReapplyMode = z.infer<typeof reapplySeriesMonitorModeSchema>;
export type SpecialsMonitoring = z.infer<typeof seriesSpecialsMonitoringSchema>;

const reviewKey = randomBytes(32);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sign = (value: unknown) =>
  createHmac("sha256", reviewKey).update(JSON.stringify(value)).digest("hex");
const SAMPLE = 25;

export const monitoringApplySchema = z
  .object({
    version: z.literal(1),
    mode: reapplySeriesMonitorModeSchema,
    specials: seriesSpecialsMonitoringSchema.default("keep"),
    expectedRevision: z.string().regex(/^[0-9a-f]{64}$/),
    reviewToken: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

interface EpisodeState {
  id: string;
  season: number;
  episode: number;
  title: string | null;
  airDate: string | null;
  monitored: boolean;
  hasFile: boolean;
}

/** First day (inclusive) that still counts as "recent" for Sonarr's Recent Episodes. */
export function recentCutoff(today: string): string {
  const date = new Date(`${today}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - RECENT_EPISODE_DAYS);
  return date.toISOString().slice(0, 10);
}

/**
 * The monitored flag a mode assigns to one regular-season episode. existing, pilot and recent
 * follow Sonarr v4 (`EpisodeRepository.SetMonitored`): existing = has a file; pilot = episode 1 of
 * the first regular season; recent = no air date yet, or aired on/after today minus 90 days.
 * Mediarr's older `future` keeps its stricter rule: an episode without an air date is not future.
 */
export function monitoredUnderMode(
  mode: StoredSeriesMonitorMode,
  episode: Pick<EpisodeState, "season" | "airDate" | "hasFile"> & { episode?: number },
  seasons: { first: number | null; last: number | null },
  today: string
): boolean {
  switch (mode) {
    case "all":
      return true;
    case "none":
      return false;
    case "future":
      return episode.airDate !== null && episode.airDate >= today;
    case "missing":
      return !episode.hasFile;
    case "existing":
      return episode.hasFile;
    case "pilot":
      return episode.season === seasons.first && episode.episode === 1;
    case "recent":
      return episode.airDate === null || episode.airDate >= recentCutoff(today);
    case "firstSeason":
      return episode.season === seasons.first;
    case "lastSeason":
      return episode.season === seasons.last;
  }
}

/**
 * A regular season's flag under a mode. Episodes TMDB adds later inherit their season's flag, so
 * all/future/missing/recent keep every regular season monitored (Mediarr's convention; Sonarr
 * monitors the seasons that have a monitored episode). existing monitors the seasons that have a
 * monitored (file-backed) episode, as Sonarr does. pilot monitors only the pilot's season: Wanted,
 * Hunts and desired state skip episodes of an unmonitored season, so an unmonitored season would
 * leave S01E01 unsearched. Later episodes in that season are still decided by the pilot rule.
 */
export function seasonMonitoredUnderMode(
  mode: StoredSeriesMonitorMode,
  season: number,
  seasons: { first: number | null; last: number | null },
  seasonHasMonitoredEpisode: boolean
): boolean {
  switch (mode) {
    case "none":
      return false;
    case "pilot":
    case "firstSeason":
      return season === seasons.first;
    case "lastSeason":
      return season === seasons.last;
    case "existing":
      return seasonHasMonitoredEpisode;
    case "all":
    case "future":
    case "missing":
    case "recent":
      return true;
  }
}

async function readState(db: Db, seriesId: string) {
  const series = await db
    .selectFrom("series")
    .select(["title"])
    .where("identity_id", "=", seriesId)
    .executeTakeFirst();
  if (!series)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.series_not_found_9b346d2de9"),
      404
    );
  const present = (column: "m.file_asset_id" | "rf.file_asset_id") =>
    column === "m.file_asset_id"
      ? db
          .selectFrom("episode_file_mappings as m")
          .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
          .innerJoin("episodes as e", "e.identity_id", "m.episode_identity_id")
          .select("m.episode_identity_id as id")
          .where("e.series_identity_id", "=", seriesId)
          .where("f.missing_since", "is", null)
      : db
          .selectFrom("episode_representation_files as rf")
          .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
          .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
          .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
          .select("r.episode_identity_id as id")
          .where("e.series_identity_id", "=", seriesId)
          .where("f.missing_since", "is", null);
  // Sequential on purpose: inside a PostgreSQL transaction every query shares one client.
  const episodes = await db
    .selectFrom("episodes")
    .select(["identity_id", "season_number", "episode_number", "title", "air_date", "monitored"])
    .where("series_identity_id", "=", seriesId)
    .where("season_number", ">=", 0)
    .orderBy("season_number")
    .orderBy("episode_number")
    .orderBy("identity_id")
    .execute();
  const seasons = await db
    .selectFrom("seasons")
    .select(["season_number", "monitored"])
    .where("series_identity_id", "=", seriesId)
    .where("season_number", ">=", 0)
    .orderBy("season_number")
    .execute();
  const mapped = await present("m.file_asset_id").execute();
  const represented = await present("rf.file_asset_id").execute();
  const withFiles = new Set([...mapped, ...represented].map((row) => row.id));
  const monitoringRevisions = await db
    .selectFrom("series_slot_monitor_intents")
    .select(["slot_key", "revision"])
    .where("series_identity_id", "=", seriesId)
    .orderBy("slot_key")
    .execute();
  const nativeRevision = (
    await db
      .selectFrom("series_native_monitor_revisions")
      .select("revision")
      .where("series_identity_id", "=", seriesId)
      .executeTakeFirst()
  )?.revision;
  return {
    title: series.title,
    monitoringRevisions,
    nativeRevision,
    episodes: episodes.map((row): EpisodeState => ({
      id: row.identity_id,
      season: row.season_number,
      episode: row.episode_number,
      title: row.title,
      airDate: row.air_date,
      monitored: row.monitored === 1,
      hasFile: withFiles.has(row.identity_id),
    })),
    seasons: seasons.map((row) => ({ season: row.season_number, monitored: row.monitored === 1 })),
  };
}

/** Target flags for every episode and season row; unchanged rows keep their current flag. */
function targets(
  state: Awaited<ReturnType<typeof readState>>,
  mode: ReapplyMode,
  specials: SpecialsMonitoring,
  today: string
) {
  const regular = state.seasons.filter((s) => s.season > 0).map((s) => s.season);
  const bounds = {
    first: regular.length ? Math.min(...regular) : null,
    last: regular.length ? Math.max(...regular) : null,
  };
  const episode = new Map<string, boolean>();
  for (const e of state.episodes) {
    if (e.season === 0)
      episode.set(e.id, specials === "keep" ? e.monitored : specials === "monitor");
    else
      episode.set(e.id, mode === "keep" ? e.monitored : monitoredUnderMode(mode, e, bounds, today));
  }
  const season = new Map<number, boolean>();
  for (const s of state.seasons) {
    if (s.season === 0) season.set(0, specials === "keep" ? s.monitored : specials === "monitor");
    else if (mode === "keep") season.set(s.season, s.monitored);
    else
      season.set(
        s.season,
        seasonMonitoredUnderMode(
          mode,
          s.season,
          bounds,
          state.episodes.some((e) => e.season === s.season && episode.get(e.id))
        )
      );
  }
  return { episode, season };
}

export async function reviewMonitoringReapply(
  db: Db,
  seriesId: string,
  mode: ReapplyMode,
  today = new Date().toISOString().slice(0, 10),
  specials: SpecialsMonitoring = "keep"
) {
  const state = await readState(db, seriesId);
  const target = targets(state, mode, specials, today);
  const toMonitor = state.episodes.filter((e) => !e.monitored && target.episode.get(e.id));
  const toUnmonitor = state.episodes.filter((e) => e.monitored && !target.episode.get(e.id));
  const seasonChanges = state.seasons
    .filter((s) => s.monitored !== target.season.get(s.season))
    .map((s) => ({ season: s.season, monitored: target.season.get(s.season) === true }));
  const label = (e: EpisodeState) => ({
    id: e.id,
    code: `S${String(e.season).padStart(2, "0")}E${String(e.episode).padStart(2, "0")}`,
    title: e.title,
    hasFile: e.hasFile,
  });
  const body = {
    version: 1 as const,
    seriesId,
    title: state.title,
    mode,
    specials,
    episodes: state.episodes.filter((e) => e.season > 0).length,
    specialEpisodes: state.episodes.filter((e) => e.season === 0).length,
    toMonitor: toMonitor.length,
    toUnmonitor: toUnmonitor.length,
    unmonitoredWithFiles: toUnmonitor.filter((e) => e.hasFile).length,
    seasonChanges,
    sampleMonitor: toMonitor.slice(0, SAMPLE).map(label),
    sampleUnmonitor: toUnmonitor.slice(0, SAMPLE).map(label),
    revision: digest({
      seriesId,
      mode,
      specials,
      today,
      episodes: state.episodes,
      seasons: state.seasons,
      ...(state.monitoringRevisions.length
        ? { monitoringRevisions: state.monitoringRevisions }
        : {}),
      ...(state.nativeRevision !== undefined ? { nativeRevision: state.nativeRevision } : {}),
    }),
  };
  return { ...body, reviewToken: sign(body) };
}

export async function applyMonitoringReapply(
  db: Db,
  seriesId: string,
  raw: unknown,
  authorize: (db: Db) => Promise<void>
) {
  const parsed = monitoringApplySchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.invalid_monitoring_reapplication_90976d41ca"),
      400
    );
  const request = parsed.data;
  return withRepresentationWrite(db, async (trx) => {
    await authorize(trx);
    await trx
      .updateTable("series")
      .set((eb) => ({ updated_at: eb.ref("updated_at") }))
      .where("identity_id", "=", seriesId)
      .execute();
    // One calendar day for the revision check and the writes, so midnight cannot fall between.
    const today = new Date().toISOString().slice(0, 10);
    const current = await reviewMonitoringReapply(
      trx,
      seriesId,
      request.mode,
      today,
      request.specials
    );
    if (
      current.revision !== request.expectedRevision ||
      !timingSafeEqual(
        Buffer.from(current.reviewToken, "hex"),
        Buffer.from(request.reviewToken, "hex")
      )
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.episodes_or_monitoring_changed_since_a9cac7a62c"),
        409
      );
    const state = await readState(trx, seriesId);
    await bumpSeriesSlotMonitoringRevisions(trx, seriesId);
    const target = targets(state, request.mode, request.specials, today);
    const now = nowIso();
    await recordEpisodeMonitorOrigin(
      trx,
      state.episodes
        .filter((episode) =>
          episode.season === 0 ? request.specials !== "keep" : request.mode !== "keep"
        )
        .map((episode) => episode.id),
      "reapply"
    );
    for (const value of [true, false]) {
      const ids = state.episodes
        .filter((e) => e.monitored !== value && target.episode.get(e.id) === value)
        .map((e) => e.id);
      for (let i = 0; i < ids.length; i += 500)
        await trx
          .updateTable("episodes")
          .set({ monitored: value ? 1 : 0, updated_at: now })
          .where("identity_id", "in", ids.slice(i, i + 500))
          .execute();
    }
    for (const change of current.seasonChanges)
      await trx
        .updateTable("seasons")
        .set({ monitored: change.monitored ? 1 : 0 })
        .where("series_identity_id", "=", seriesId)
        .where("season_number", "=", change.season)
        .execute();
    return {
      version: 1 as const,
      mode: request.mode,
      specials: request.specials,
      monitored: current.toMonitor,
      unmonitored: current.toUnmonitor,
      seasonsChanged: current.seasonChanges.length,
    };
  });
}

/** Season pass (ledger #269 G5): one batch is bounded so a review stays readable. */
export const SEASON_PASS_LIMIT = 50;
export const seasonPassReviewSchema = z
  .object({
    seriesIds: z.array(z.string().uuid()).min(1).max(SEASON_PASS_LIMIT),
    mode: reapplySeriesMonitorModeSchema,
    specials: seriesSpecialsMonitoringSchema.default("keep"),
  })
  .strict();
export const seasonPassApplySchema = z
  .object({
    version: z.literal(1),
    mode: reapplySeriesMonitorModeSchema,
    specials: seriesSpecialsMonitoringSchema.default("keep"),
    items: z
      .array(
        z
          .object({
            seriesId: z.string().uuid(),
            expectedRevision: z.string().regex(/^[0-9a-f]{64}$/),
            reviewToken: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict()
      )
      .min(1)
      .max(SEASON_PASS_LIMIT),
  })
  .strict();

interface ItemError {
  ok: false;
  seriesId: string;
  code: string;
  message: string;
}
const itemError = (seriesId: string, error: unknown): ItemError => ({
  ok: false,
  seriesId,
  code: error instanceof AppError ? error.code : "INTERNAL",
  message: error instanceof AppError ? error.message : "Unexpected failure",
});

/** One review per series, each signed on its own; a missing series is a per-item error. */
export async function reviewSeasonPass(db: Db, raw: unknown) {
  const parsed = seasonPassReviewSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.invalid_season_pass_77d746d6f5"),
      400
    );
  const { mode, specials } = parsed.data;
  const today = new Date().toISOString().slice(0, 10);
  const items = [];
  for (const seriesId of [...new Set(parsed.data.seriesIds)]) {
    try {
      items.push({
        ok: true as const,
        ...(await reviewMonitoringReapply(db, seriesId, mode, today, specials)),
      });
    } catch (error) {
      items.push(itemError(seriesId, error));
    }
  }
  return { version: 1 as const, mode, specials, items };
}

/**
 * Applies each reviewed series in its own transaction through the single-series apply, so one
 * stale or removed series never blocks the rest. Deny-all refuses the whole batch before any write.
 */
export async function applySeasonPass(db: Db, raw: unknown, authorize: (db: Db) => Promise<void>) {
  const parsed = seasonPassApplySchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.invalid_season_pass_77d746d6f5"),
      400
    );
  const { mode, specials, items } = parsed.data;
  await authorize(db);
  const results: (
    | ({ ok: true; seriesId: string } & Awaited<ReturnType<typeof applyMonitoringReapply>>)
    | ItemError
  )[] = [];
  const seen = new Set<string>();
  let denied = false;
  for (const item of items) {
    if (seen.has(item.seriesId)) continue;
    seen.add(item.seriesId);
    // Deny-all switched on mid-batch: nothing more is written; every remaining series is denied.
    if (denied) {
      results.push({
        ok: false,
        seriesId: item.seriesId,
        code: ErrorCode.EFFECT_DENIED,
        message: "Library changes are disabled in the current runtime mode",
      });
      continue;
    }
    try {
      results.push({
        ok: true as const,
        seriesId: item.seriesId,
        ...(await applyMonitoringReapply(
          db,
          item.seriesId,
          {
            version: 1,
            mode,
            specials,
            expectedRevision: item.expectedRevision,
            reviewToken: item.reviewToken,
          },
          authorize
        )),
      });
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.EFFECT_DENIED) denied = true;
      results.push(itemError(item.seriesId, error));
    }
  }
  return {
    version: 1 as const,
    mode,
    specials,
    applied: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    denied: results.filter((r) => !r.ok && r.code === ErrorCode.EFFECT_DENIED).length,
    results,
  };
}
