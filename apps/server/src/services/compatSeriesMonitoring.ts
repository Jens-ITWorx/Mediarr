import { nowIso, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  readSeriesSlotMonitoring,
  seriesSlotFallback,
  readSeriesSlotSeasons,
  type SeriesSlotSeasonSelection,
} from "@mediarr/domain";
import { personaProfileId, personaScopedProfileIds, setSeriesRepresentationMonitoring, type PersonaVariant } from "./compatRepresentation.js";

type SeriesMonitorRow = {
  identity_id: string;
  representation_profile_id: string | null;
  monitored: number;
};
export async function seriesPersonaSeasons(
  db: Db,
  id: string,
  slotKey: string | null,
  seasons: readonly { seasonNumber: number; monitored: boolean }[]
): Promise<Map<number, boolean>> {
  const owner = slotKey
    ? await db
        .selectFrom("series")
        .select(["identity_id", "representation_profile_id", "monitored"])
        .where("identity_id", "=", id)
        .executeTakeFirst()
    : undefined;
  const scopedProfile = owner ? await personaProfileId(db, owner.representation_profile_id, slotKey) : null;
  const selection = slotKey && scopedProfile
    ? (await readSeriesSlotSeasons(db, [id])).get(id)?.get(slotKey)
    : undefined;
  const inherited = owner && scopedProfile
    ? ((await seriesPersonaMonitoring(db, [owner], slotKey)).get(id) ?? false)
    : true;
  return new Map(
    seasons.map((season) => [
      season.seasonNumber,
      season.monitored && (selection?.get(season.seasonNumber) ?? inherited),
    ])
  );
}
/** Constant query count per bounded page; no episode materialisation for a read. */
export async function seriesPersonaMonitoring(
  db: Db,
  rows: readonly SeriesMonitorRow[],
  slotKey: string | null
): Promise<Map<string, boolean>> {
  const result = new Map(rows.map((row) => [row.identity_id, row.monitored === 1]));
  const scopedProfiles = await personaScopedProfileIds(db, slotKey);
  const scoped = slotKey
    ? rows.filter((row) => row.representation_profile_id !== null && scopedProfiles.has(row.representation_profile_id))
    : [];
  if (!slotKey || !scoped.length) return result;
  const wishes = await readSeriesSlotMonitoring(
    db,
    scoped.map((row) => row.identity_id)
  );
  const active = new Set<string>();
  const explicitCounts = new Map<string, number>();
  const episodeCounts = new Map<string, number>();
  for (let i = 0; i < scoped.length; i += 500) {
    const explicit = await db
      .selectFrom("episode_representations")
      .innerJoin("episodes", "episodes.identity_id", "episode_representations.episode_identity_id")
      .select((eb) => [
        "episodes.series_identity_id",
        eb.fn.countAll<number>().as("n"),
        eb.fn.max<number>("episode_representations.monitored").as("active"),
      ])
      .where(
        "episodes.series_identity_id",
        "in",
        scoped.slice(i, i + 500).map((row) => row.identity_id)
      )
      .where("episode_representations.slot_key", "=", slotKey)
      .groupBy("episodes.series_identity_id")
      .execute();
    for (const row of explicit) {
      explicitCounts.set(row.series_identity_id, Number(row.n));
      if (Number(row.active) === 1) active.add(row.series_identity_id);
    }
    const counts = await db
      .selectFrom("episodes")
      .select((eb) => ["series_identity_id", eb.fn.countAll<number>().as("n")])
      .where(
        "series_identity_id",
        "in",
        scoped.slice(i, i + 500).map((row) => row.identity_id)
      )
      .groupBy("series_identity_id")
      .execute();
    for (const row of counts) episodeCounts.set(row.series_identity_id, Number(row.n));
  }
  const profiles = new Map(
    (await new RepresentationProfileRepository(db).list("series")).map((profile) => [
      profile.id,
      profile,
    ])
  );
  for (const row of scoped) {
    const slot = profiles
      .get(row.representation_profile_id!)
      ?.slots.find((slot) => slot.key === slotKey);
    result.set(
      row.identity_id,
      row.monitored === 1 &&
        Boolean(
          slot &&
          (active.has(row.identity_id) ||
            (((episodeCounts.get(row.identity_id) ?? 0) === 0 ||
              (explicitCounts.get(row.identity_id) ?? 0) <
                (episodeCounts.get(row.identity_id) ?? 0)) &&
              seriesSlotFallback(wishes, row.identity_id, slotKey, slot.required)))
        )
    );
  }
  return result;
}

/** Caller holds the existing configuration fence; false never disables another persona globally. */
export async function setSeriesPersonaMonitoring(
  db: Db,
  id: string,
  variant: PersonaVariant,
  monitored: boolean,
  initialize = false,
  seasons?: readonly SeriesSlotSeasonSelection[]
): Promise<void> {
  const owner = await db
    .selectFrom("series")
    .select("representation_profile_id")
    .where("identity_id", "=", id)
    .executeTakeFirstOrThrow();
  const singleSlot = owner.representation_profile_id !== null &&
    !(await personaScopedProfileIds(db, variant.slotKey)).has(owner.representation_profile_id);
  if (!variant.slotKey || singleSlot || (!initialize && owner.representation_profile_id === null)) {
    await db
      .updateTable("series")
      .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
      .where("identity_id", "=", id)
      .execute();
    return;
  }
  await setSeriesRepresentationMonitoring(db, id, variant, monitored, seasons);
  if (monitored)
    await db
      .updateTable("series")
      .set({ monitored: 1, updated_at: nowIso() })
      .where("identity_id", "=", id)
      .execute();
  else {
    await db
      .updateTable("episode_representations")
      .set({ monitored: 0, updated_at: nowIso() })
      .where("slot_key", "=", variant.slotKey)
      .where(
        "episode_identity_id",
        "in",
        db.selectFrom("episodes").select("identity_id").where("series_identity_id", "=", id)
      )
      .execute();
  }
}
