import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "./representation-write.js";
import { RepresentationProfileRepository } from "./representations.js";
import { PolicyWriteConflict } from "./policy-errors.js";
import { resolveVideoSlot } from "./video-root-overrides.js";

export type SeriesSlotMonitoringReasonCode =
  "owner-unavailable" | "slot-unavailable" | "revision-changed" | "revision-exhausted";
const monitorMessages: Record<SeriesSlotMonitoringReasonCode, string> = {
  "owner-unavailable": "Series monitoring owner is unavailable",
  "slot-unavailable": "Series monitoring slot is unavailable",
  "revision-changed": "Series monitoring revision changed",
  "revision-exhausted": "Series monitoring revision exhausted",
};
export class SeriesSlotMonitoringError extends PolicyWriteConflict {
  constructor(readonly reasonCode: SeriesSlotMonitoringReasonCode) {
    super(monitorMessages[reasonCode]);
    this.name = "SeriesSlotMonitoringError";
  }
}
/** Caller holds configuration -> Series item lock. Native monitoring changes invalidate old contexts. */
export async function bumpSeriesSlotMonitoringRevisions(db: Db, seriesId: string): Promise<void> {
  return bumpSeriesNativeMonitoringBatch(db, [seriesId]);
}
/** Configuration fence and item locks are held by the native caller. */
export async function bumpSeriesNativeMonitoringBatch(
  db: Db,
  seriesIds: readonly string[]
): Promise<void> {
  const ids = [...new Set(seriesIds)];
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    const epochs = await db
      .selectFrom("series_native_monitor_revisions")
      .selectAll()
      .where("series_identity_id", "in", batch)
      .execute();
    const current = new Map(epochs.map((row) => [row.series_identity_id, row.revision]));
    const revisions = batch.map((id) => ({
      series_identity_id: id,
      revision: (current.get(id) ?? 0) + 1,
    }));
    const parents = await db
      .selectFrom("series_slot_monitor_intents")
      .select("revision")
      .where("series_identity_id", "in", batch)
      .execute();
    if (
      revisions.some(
        (row) => !Number.isSafeInteger(row.revision) || row.revision > 2_147_483_647
      ) ||
      parents.some((row) => !Number.isSafeInteger(row.revision) || row.revision >= 2_147_483_647)
    )
      throw new SeriesSlotMonitoringError("revision-exhausted");
    await db
      .insertInto("series_native_monitor_revisions")
      .values(revisions)
      .onConflict((oc) =>
        oc
          .column("series_identity_id")
          .doUpdateSet((eb) => ({ revision: eb.ref("excluded.revision") }))
      )
      .execute();
    if (parents.length)
      await db
        .updateTable("series_slot_monitor_intents")
        .set({ revision: sql<number>`revision+1`, updated_at: nowIso() })
        .where("series_identity_id", "in", batch)
        .execute();
  }
}
async function lockNativeSeriesBatch(db: Db, seriesIds: readonly string[]): Promise<string[]> {
  const result: string[] = [];
  const ids = [...new Set(seriesIds)].sort();
  for (let i = 0; i < ids.length; i += 500) {
    let query = db
      .selectFrom("series")
      .select("identity_id")
      .where("identity_id", "in", ids.slice(i, i + 500))
      .orderBy("identity_id");
    if (isPostgresDb(db)) query = query.forUpdate();
    result.push(...(await query.execute()).map((row) => row.identity_id));
  }
  return result;
}
export async function setNativeSeriesMonitoring(
  db: Db,
  seriesIds: readonly string[],
  monitored: boolean
): Promise<number> {
  return withRepresentationWrite(db, async (trx) => {
    const ids = await lockNativeSeriesBatch(trx, seriesIds);
    await bumpSeriesNativeMonitoringBatch(trx, ids);
    let updated = 0;
    for (let i = 0; i < ids.length; i += 500) {
      const row = await trx
        .updateTable("series")
        .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
        .where("identity_id", "in", ids.slice(i, i + 500))
        .executeTakeFirst();
      updated += Number(row.numUpdatedRows);
    }
    return updated;
  });
}
export async function setNativeEpisodeMonitoring(
  db: Db,
  episodeIds: readonly string[],
  monitored: boolean,
  origin: "native-episode" | "reapply" = "native-episode"
): Promise<{ updated: number; changedIds: string[] }> {
  return withRepresentationWrite(db, async (trx) => {
    const ids = [...new Set(episodeIds)],
      episodes: { identity_id: string; series_identity_id: string; monitored: number }[] = [];
    for (let i = 0; i < ids.length; i += 500)
      episodes.push(
        ...(await trx
          .selectFrom("episodes")
          .select(["identity_id", "series_identity_id", "monitored"])
          .where("identity_id", "in", ids.slice(i, i + 500))
          .execute())
      );
    await lockNativeSeriesBatch(
      trx,
      episodes.map((row) => row.series_identity_id)
    );
    await bumpSeriesNativeMonitoringBatch(
      trx,
      episodes.map((row) => row.series_identity_id)
    );
    const existing = new Map(episodes.map((row) => [row.identity_id, row]));
    const selected = ids.filter((id) => existing.has(id));
    let updated = 0;
    for (let i = 0; i < selected.length; i += 500) {
      const row = await trx
        .updateTable("episodes")
        .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
        .where("identity_id", "in", selected.slice(i, i + 500))
        .executeTakeFirst();
      updated += Number(row.numUpdatedRows);
    }
    await recordEpisodeMonitorOrigin(trx, selected, origin);
    return {
      updated,
      changedIds: selected.filter((id) => existing.get(id)!.monitored !== (monitored ? 1 : 0)),
    };
  });
}
export type EpisodeMonitorOrigin = "metadata" | "native-episode" | "native-season" | "reapply";
export async function recordEpisodeMonitorOrigin(
  db: Db,
  ids: readonly string[],
  origin: EpisodeMonitorOrigin
): Promise<void> {
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    if (!batch.length) continue;
    await db
      .insertInto("episode_monitor_origins")
      .values(batch.map((id) => ({ episode_identity_id: id, origin })))
      .onConflict((oc) => oc.column("episode_identity_id").doUpdateSet({ origin }))
      .execute();
  }
}

export type SeriesSlotMonitorIntent = {
  series_identity_id: string;
  slot_key: string;
  monitored: number;
  revision: number;
};
export type SeriesSlotMonitoring = Map<string, Map<string, boolean>>;
export type EpisodeSlotMonitoringContext = {
  identity_id: string;
  series_identity_id: string;
  season_number: number;
};
export type SeriesSlotSeasonSelection = { seasonNumber: number; monitored: boolean };
export type SeriesSlotSeasons = Map<string, Map<string, Map<number, boolean>>>;
export function seriesSlotSeasonGateSql(
  seriesId: ReturnType<typeof sql>,
  slotKey: string,
  seasonNumber: ReturnType<typeof sql>
) {
  return sql<number>`coalesce((select sw.monitored from series_slot_season_monitor_intents sw where sw.series_identity_id=${seriesId} and sw.slot_key=${slotKey} and sw.season_number=${seasonNumber}),1)`;
}
export async function readEpisodeSlotSeasonGates(
  db: Db,
  episodeIds: readonly string[]
): Promise<SeriesSlotMonitoring> {
  const result: SeriesSlotMonitoring = new Map();
  for (let i = 0; i < episodeIds.length; i += 500) {
    const episodes = await db
      .selectFrom("episodes")
      .select(["identity_id", "series_identity_id", "season_number"])
      .where("identity_id", "in", episodeIds.slice(i, i + 500))
      .execute();
    const selected = await readSeriesSlotSeasons(db, [
      ...new Set(episodes.map((row) => row.series_identity_id)),
    ]);
    for (const episode of episodes) {
      const slots = new Map<string, boolean>();
      for (const [key, seasons] of selected.get(episode.series_identity_id) ?? []) {
        const flag = seasons.get(episode.season_number);
        if (flag !== undefined) slots.set(key, flag);
      }
      if (slots.size) result.set(episode.identity_id, slots);
    }
  }
  return result;
}
export async function readSeriesSlotSeasons(
  db: Db,
  seriesIds: readonly string[]
): Promise<SeriesSlotSeasons> {
  const result: SeriesSlotSeasons = new Map();
  for (let i = 0; i < seriesIds.length; i += 500) {
    const rows = await db
      .selectFrom("series_slot_season_monitor_intents")
      .selectAll()
      .where("series_identity_id", "in", seriesIds.slice(i, i + 500))
      .execute();
    for (const row of rows) {
      if (!result.has(row.series_identity_id)) result.set(row.series_identity_id, new Map());
      const slots = result.get(row.series_identity_id)!;
      if (!slots.has(row.slot_key)) slots.set(row.slot_key, new Map());
      slots.get(row.slot_key)!.set(row.season_number, row.monitored === 1);
    }
  }
  return result;
}
/** Explicit episode rows take precedence; wishes govern only absent representations. */
export function seriesSlotFallback(
  intents: SeriesSlotMonitoring,
  seriesId: string,
  slotKey: string,
  required: boolean
): boolean {
  return intents.get(seriesId)?.get(slotKey) ?? required;
}
export function seriesSlotFallbackSql(
  seriesId: ReturnType<typeof sql>,
  slotKey: string,
  required: boolean,
  seasonNumber?: ReturnType<typeof sql>
) {
  const season = seasonNumber ? seriesSlotSeasonGateSql(seriesId, slotKey, seasonNumber) : sql`1`;
  return sql<number>`(coalesce((select wish.monitored from series_slot_monitor_intents wish where wish.series_identity_id = ${seriesId} and wish.slot_key = ${slotKey}), ${required ? 1 : 0}) * ${season})`;
}
export async function readSeriesSlotMonitoring(
  db: Db,
  seriesIds: readonly string[]
): Promise<SeriesSlotMonitoring> {
  const result: SeriesSlotMonitoring = new Map();
  for (let offset = 0; offset < seriesIds.length; offset += 500) {
    const rows = await db
      .selectFrom("series_slot_monitor_intents")
      .select(["series_identity_id", "slot_key", "monitored"])
      .where("series_identity_id", "in", seriesIds.slice(offset, offset + 500))
      .execute();
    for (const row of rows) {
      if (!result.has(row.series_identity_id)) result.set(row.series_identity_id, new Map());
      result.get(row.series_identity_id)!.set(row.slot_key, row.monitored === 1);
    }
  }
  return result;
}
export async function readEpisodeSlotMonitoring(
  db: Db,
  episodeIds: readonly string[]
): Promise<SeriesSlotMonitoring> {
  const result: SeriesSlotMonitoring = new Map();
  for (let offset = 0; offset < episodeIds.length; offset += 500) {
    const episodes = await db
      .selectFrom("episodes")
      .select(["identity_id", "series_identity_id", "season_number"])
      .where("identity_id", "in", episodeIds.slice(offset, offset + 500))
      .execute();
    const { monitorIntents } = await readEpisodeSlotMonitoringContext(db, episodes);
    for (const [id, slots] of monitorIntents) result.set(id, slots);
  }
  return result;
}

/** Reuse a bounded candidate page's episode identity/season context without reading it again. */
export async function readEpisodeSlotMonitoringContext(
  db: Db,
  episodeContext: readonly EpisodeSlotMonitoringContext[]
): Promise<{ monitorIntents: SeriesSlotMonitoring; seasonGates: SeriesSlotMonitoring }> {
  const monitorIntents: SeriesSlotMonitoring = new Map();
  const seasonGates: SeriesSlotMonitoring = new Map();
  for (let offset = 0; offset < episodeContext.length; offset += 500) {
    const episodes = episodeContext.slice(offset, offset + 500);
    const seriesIds = [...new Set(episodes.map((row) => row.series_identity_id))];
    const wishes = await readSeriesSlotMonitoring(db, seriesIds);
    const seasons = await readSeriesSlotSeasons(db, seriesIds);
    for (const episode of episodes) {
      const slots = new Map(wishes.get(episode.series_identity_id));
      const gates = new Map<string, boolean>();
      for (const [key, selected] of seasons.get(episode.series_identity_id) ?? []) {
        const flag = selected.get(episode.season_number);
        if (flag !== undefined) {
          slots.set(key, (slots.get(key) ?? true) && flag);
          gates.set(key, flag);
        }
      }
      if (slots.size) monitorIntents.set(episode.identity_id, slots);
      if (gates.size) seasonGates.set(episode.identity_id, gates);
    }
  }
  return { monitorIntents, seasonGates };
}
export async function setSeriesSlotMonitoring(
  db: Db,
  seriesId: string,
  slotKey: string,
  monitored: boolean,
  expectedRevision?: number,
  seasons?: readonly SeriesSlotSeasonSelection[]
): Promise<number> {
  return withRepresentationWrite(db, async (trx) => {
    if (
      seasons &&
      (seasons.length > 1000 ||
        new Set(seasons.map((season) => season.seasonNumber)).size !== seasons.length ||
        seasons.some(
          (season) =>
            !Number.isSafeInteger(season.seasonNumber) ||
            season.seasonNumber < 0 ||
            typeof season.monitored !== "boolean"
        ))
    )
      throw new SeriesSlotMonitoringError("slot-unavailable");
    let query = trx
      .selectFrom("series")
      .select("representation_profile_id")
      .where("identity_id", "=", seriesId);
    if (isPostgresDb(trx)) query = query.forUpdate();
    const owner = await query.executeTakeFirst();
    if (!owner) throw new SeriesSlotMonitoringError("owner-unavailable");
    const profiles = new RepresentationProfileRepository(trx);
    const profile = owner.representation_profile_id
      ? await profiles.get(owner.representation_profile_id)
      : await profiles.defaultFor("series");
    if (!profile?.slots.some((slot) => slot.key === slotKey))
      throw new SeriesSlotMonitoringError("slot-unavailable");
    await resolveVideoSlot(trx, { domain: "series", id: seriesId }, profile, slotKey);
    const row = await trx
      .selectFrom("series_slot_monitor_intents")
      .select("revision")
      .where("series_identity_id", "=", seriesId)
      .where("slot_key", "=", slotKey)
      .executeTakeFirst();
    if (
      expectedRevision !== undefined &&
      (!Number.isSafeInteger(expectedRevision) || expectedRevision !== (row?.revision ?? 0))
    )
      throw new SeriesSlotMonitoringError("revision-changed");
    const revision = (row?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision) || revision < 1 || revision > 2_147_483_647)
      throw new SeriesSlotMonitoringError("revision-exhausted");
    if (row) {
      const updated = await trx
        .updateTable("series_slot_monitor_intents")
        .set({ monitored: monitored ? 1 : 0, revision, updated_at: nowIso() })
        .where("series_identity_id", "=", seriesId)
        .where("slot_key", "=", slotKey)
        .where("revision", "=", row.revision)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1)
        throw new SeriesSlotMonitoringError("revision-changed");
    } else
      await trx
        .insertInto("series_slot_monitor_intents")
        .values({
          series_identity_id: seriesId,
          slot_key: slotKey,
          monitored: monitored ? 1 : 0,
          revision,
          updated_at: nowIso(),
        })
        .execute();
    for (const season of seasons ?? []) {
      await trx
        .insertInto("series_slot_season_monitor_intents")
        .values({
          series_identity_id: seriesId,
          slot_key: slotKey,
          season_number: season.seasonNumber,
          monitored: season.monitored ? 1 : 0,
        })
        .onConflict((oc) =>
          oc
            .columns(["series_identity_id", "slot_key", "season_number"])
            .doUpdateSet({ monitored: season.monitored ? 1 : 0 })
        )
        .execute();
      // Explicit positives open shared admission; durable sibling negatives remain independent.
      // A later native global OFF still gates every persona.
      if (season.monitored && monitored) {
        await trx
          .updateTable("seasons")
          .set({ monitored: 1 })
          .where("series_identity_id", "=", seriesId)
          .where("season_number", "=", season.seasonNumber)
          .execute();
        const automatic = await trx
          .selectFrom("episodes")
          .innerJoin(
            "episode_monitor_origins",
            "episode_monitor_origins.episode_identity_id",
            "episodes.identity_id"
          )
          .select("episodes.identity_id")
          .where("episodes.series_identity_id", "=", seriesId)
          .where("episodes.season_number", "=", season.seasonNumber)
          .where("episodes.monitored", "=", 0)
          .where("episode_monitor_origins.origin", "in", ["metadata", "native-season"])
          .execute();
        for (let i = 0; i < automatic.length; i += 500)
          await trx
            .updateTable("episodes")
            .set({ monitored: 1, updated_at: nowIso() })
            .where(
              "identity_id",
              "in",
              automatic.slice(i, i + 500).map((row) => row.identity_id)
            )
            .execute();
      }
    }
    return revision;
  });
}
