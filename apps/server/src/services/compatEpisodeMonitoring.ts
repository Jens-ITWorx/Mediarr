import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import {
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
  bumpSeriesSlotMonitoringRevisions,
  readEpisodeSlotMonitoring,
  readEpisodeSlotSeasonGates,
  seriesSlotFallback,
  setNativeEpisodeMonitoring,
  resolveVideoSlot,
  validateRepresentationAssignment,
  withRepresentationWrite,
} from "@mediarr/domain";
import { representationSelectionError } from "./representationSelection.js";
import { personaScopedProfileIds } from "./compatRepresentation.js";

/** The per-persona choice is subordinate to native Series/season/episode OFF authority. */
export async function compatEpisodeMonitoring(
  db: Db,
  ids: readonly string[],
  slotKey: string | null
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const profiles = new Map<string, Awaited<ReturnType<RepresentationProfileRepository["get"]>>>();
  const scopedProfiles = await personaScopedProfileIds(db, slotKey);
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500);
    const rows = await db
      .selectFrom("episodes as e")
      .innerJoin("series as s", "s.identity_id", "e.series_identity_id")
      .leftJoin("seasons as season", (join) =>
        join
          .onRef("season.series_identity_id", "=", "e.series_identity_id")
          .onRef("season.season_number", "=", "e.season_number")
      )
      .select([
        "e.identity_id",
        "e.monitored",
        "s.representation_profile_id",
        "s.monitored as owner_monitored",
        "season.monitored as season_monitored",
      ])
      .where("e.identity_id", "in", chunk)
      .execute();
    const wishes = await readEpisodeSlotMonitoring(db, chunk);
    const gates = await readEpisodeSlotSeasonGates(db, chunk);
    const reps = slotKey
      ? await db
          .selectFrom("episode_representations")
          .select(["episode_identity_id", "monitored"])
          .where("episode_identity_id", "in", chunk)
          .where("slot_key", "=", slotKey)
          .execute()
      : [];
    const explicit = new Map(reps.map((row) => [row.episode_identity_id, row.monitored]));
    for (const row of rows) {
      if (!slotKey || !row.representation_profile_id || !scopedProfiles.has(row.representation_profile_id)) {
        result.set(row.identity_id, row.monitored === 1);
        continue;
      }
      if (!profiles.has(row.representation_profile_id))
        profiles.set(
          row.representation_profile_id,
          await new RepresentationProfileRepository(db).get(row.representation_profile_id)
        );
      const slot = profiles
        .get(row.representation_profile_id)
        ?.slots.find((s) => s.key === slotKey);
      const selected = explicit.get(row.identity_id);
      result.set(
        row.identity_id,
        Boolean(
          slot &&
          row.monitored === 1 &&
          row.owner_monitored === 1 &&
          row.season_monitored !== 0 &&
          gates.get(row.identity_id)?.get(slotKey) !== false &&
          (selected === undefined
            ? seriesSlotFallback(wishes, row.identity_id, slotKey, slot.required)
            : selected === 1)
        )
      );
    }
  }
  return result;
}

/** One config transaction; lock Series in stable order, and never mutate a sibling or native flag. */
export async function setCompatEpisodeMonitoring(
  db: Db,
  numericIds: readonly number[],
  slotKey: string | null,
  monitored: boolean
) {
  if (!numericIds.length) return [];
  return withRepresentationWrite(db, async (trx) => {
    const ids = [...new Set(numericIds)];
    const resolved = new Map<number, string>();
    for (let offset = 0; offset < ids.length; offset += 500) {
      const rows = await trx
        .selectFrom("compat_numeric_ids")
        .select(["numeric_id", "resource_ref"])
        .where("numeric_id", "in", ids.slice(offset, offset + 500))
        .execute();
      for (const row of rows)
        if (row.resource_ref.startsWith("episode:"))
          resolved.set(row.numeric_id, row.resource_ref.slice("episode:".length));
    }
    const episodeIds = [...resolved.values()];
    if (!episodeIds.length) return [];
    const groups = new Map<string, string[]>();
    for (let offset = 0; offset < episodeIds.length; offset += 500) {
      const episodes = await trx
        .selectFrom("episodes")
        .select(["identity_id", "series_identity_id"])
        .where("identity_id", "in", episodeIds.slice(offset, offset + 500))
        .execute();
      for (const episode of episodes) {
        const group = groups.get(episode.series_identity_id) ?? [];
        group.push(episode.identity_id);
        groups.set(episode.series_identity_id, group);
      }
    }
    const updated = new Set<string>();
    for (const [seriesId, selected] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const lock = await trx
        .updateTable("series")
        .set((eb) => ({ updated_at: eb.ref("updated_at") }))
        .where("identity_id", "=", seriesId)
        .executeTakeFirst();
      if (!Number(lock.numUpdatedRows)) continue;
      const owner = await trx
        .selectFrom("series")
        .select("representation_profile_id")
        .where("identity_id", "=", seriesId)
        .executeTakeFirstOrThrow();
      if (!slotKey || owner.representation_profile_id === null ||
          !(await personaScopedProfileIds(trx, slotKey)).has(owner.representation_profile_id)) {
        await setNativeEpisodeMonitoring(trx, selected, monitored);
      } else {
        await bumpSeriesSlotMonitoringRevisions(trx, seriesId);
        let profile;
        try {
          profile = await validateRepresentationAssignment(
            trx,
            "series",
            owner.representation_profile_id
          );
        } catch (error) {
          representationSelectionError(error);
        }
        if (!profile?.slots.some((s) => s.key === slotKey))
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.current_representation_setup_does_not_ad9f96fa3d"),
            409
          );
        const { slot } = await resolveVideoSlot(
          trx,
          { domain: "series", id: seriesId },
          profile,
          slotKey
        );
        const repository = new EpisodeRepresentationRepository(trx);
        for (const episodeId of selected) {
          const existing = await trx
            .selectFrom("episode_representations")
            .select(["root_folder_id", "quality_profile_id"])
            .where("episode_identity_id", "=", episodeId)
            .where("slot_key", "=", slotKey)
            .executeTakeFirst();
          if (
            existing &&
            (existing.root_folder_id !== slot.rootFolderId ||
              existing.quality_profile_id !== slot.qualityProfileId)
          )
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.existing_representation_differs_from_its_8e0aeb82cb"),
              409
            );
          const repId = await repository.ensureSlot({
            episodeIdentityId: episodeId,
            slotKey,
            rootFolderId: slot.rootFolderId,
            qualityProfileId: slot.qualityProfileId,
            monitored,
          });
          await trx
            .updateTable("episode_representations")
            .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
            .where("id", "=", repId)
            .execute();
        }
      }
      for (const id of selected) updated.add(id);
    }
    const actual = await compatEpisodeMonitoring(trx, [...updated], slotKey);
    return ids.flatMap((id) => {
      const episodeId = resolved.get(id);
      return episodeId && updated.has(episodeId)
        ? [{ id, monitored: actual.get(episodeId) ?? false }]
        : [];
    });
  });
}
