import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { RepresentationProfileRepository, type RepresentationSlot } from "@mediarr/domain";
import type { ChangeImpact } from "./operations.js";

type DraftSlot = Pick<
  RepresentationSlot,
  "key" | "label" | "qualityProfileId" | "rootFolderId" | "clientTag" | "required"
>;

export interface SlotImpact {
  key: string;
  change: "added" | "removed" | "changed" | "unchanged";
  changedFields: string[];
  /** realized representations of this slot on governed items today */
  representations: number;
  /** of those, how many have a present file */
  withFiles: number;
  /** items (movies or monitored episodes) a newly required slot makes wanted */
  newlyWanted: number;
}

const FIELDS = ["label", "qualityProfileId", "rootFolderId", "clientTag", "required"] as const;

/**
 * Change Planner impact of editing a Movie/Series representation profile's slots before saving
 * (#229): which slots are added, removed or changed, how many realized representations and present
 * files each touches, and how many items a new required slot makes wanted. Read-only.
 */
export async function planRepresentationChange(
  db: Db,
  input: { profileId: string; slots: DraftSlot[] }
): Promise<ChangeImpact> {
  const profile = await new RepresentationProfileRepository(db).get(input.profileId);
  if (!profile) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.representation_profile_not_found_1cd6605fe4"), 404);
  if (profile.domain !== "movie" && profile.domain !== "series")
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.impact_preview_supports_movie_and_1087830c87"),
      400
    );
  if (!input.slots.length || new Set(input.slots.map((s) => s.key)).size !== input.slots.length)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.slots_must_be_non_empty_0574008b4b"), 400);

  const table = profile.domain === "movie" ? "movies" : "series";
  // Governed items as a subquery: no id list, so any library size stays within bind limits. Like
  // resolveForItem, the default also governs items whose profile id points at a deleted profile.
  const governedIds = () =>
    db
      .selectFrom(table)
      .select("identity_id")
      .where((eb) =>
        profile.isDefault
          ? eb.or([
              eb("representation_profile_id", "=", profile.id),
              eb("representation_profile_id", "is", null),
              eb(
                "representation_profile_id",
                "not in",
                eb.selectFrom("representation_profiles").select("id")
              ),
            ])
          : eb("representation_profile_id", "=", profile.id)
      );
  const governedCount = Number(
    (
      await db
        .selectFrom(governedIds().as("g"))
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow()
    ).n
  );

  // Realized representations per slot of governed items, with whether a present file fills them
  // and which wanted unit (monitored movie / monitored regular episode) they belong to, if any.
  const reps =
    profile.domain === "movie"
      ? await db
          .selectFrom("movie_representations as r")
          .innerJoin("movie_editions as e", "e.id", "r.edition_id")
          .innerJoin("movies as m", "m.identity_id", "e.movie_identity_id")
          .select((eb) => [
            "r.slot_key as slot_key",
            eb
              .case()
              .when("m.monitored", "=", 1)
              .then(eb.ref("m.identity_id"))
              .else(null)
              .end()
              .as("wantedUnit"),
            eb
              .exists(
                eb
                  .selectFrom("movie_representation_files as rf")
                  .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
                  .select("rf.representation_id")
                  .whereRef("rf.representation_id", "=", "r.id")
                  .where("f.missing_since", "is", null)
              )
              .as("filled"),
          ])
          .where("e.movie_identity_id", "in", governedIds())
          .execute()
      : await db
          .selectFrom("episode_representations as r")
          .innerJoin("episodes as ep", "ep.identity_id", "r.episode_identity_id")
          .select((eb) => [
            "r.slot_key as slot_key",
            eb
              .case()
              .when(eb.and([eb("ep.monitored", "=", 1), eb("ep.season_number", ">", 0)]))
              .then(eb.ref("ep.identity_id"))
              .else(null)
              .end()
              .as("wantedUnit"),
            eb
              .exists(
                eb
                  .selectFrom("episode_representation_files as rf")
                  .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
                  .select("rf.representation_id")
                  .whereRef("rf.representation_id", "=", "r.id")
                  .where("f.missing_since", "is", null)
              )
              .as("filled"),
          ])
          .where("ep.series_identity_id", "in", governedIds())
          .execute();
  const wantedUnits =
    profile.domain === "movie"
      ? Number(
          (
            await db
              .selectFrom("movies")
              .select((eb) => eb.fn.countAll<number>().as("n"))
              .where("identity_id", "in", governedIds())
              .where("monitored", "=", 1)
              .executeTakeFirstOrThrow()
          ).n
        )
      : Number(
          (
            await db
              .selectFrom("episodes")
              .select((eb) => eb.fn.countAll<number>().as("n"))
              .where("series_identity_id", "in", governedIds())
              .where("monitored", "=", 1)
              .where("season_number", ">", 0)
              .executeTakeFirstOrThrow()
          ).n
        );

  const before = new Map(profile.slots.map((slot) => [slot.key, slot]));
  const after = new Map(input.slots.map((slot) => [slot.key, slot]));
  const slots: SlotImpact[] = [...new Set([...before.keys(), ...after.keys()])]
    .sort()
    .map((key) => {
      const prior = before.get(key);
      const next = after.get(key);
      const changedFields =
        prior && next
          ? FIELDS.filter((field) => (prior[field] ?? null) !== (next[field] ?? null))
          : [];
      const ofSlot = reps.filter((r) => r.slot_key === key);
      const representations = ofSlot.length;
      const withFiles = ofSlot.filter((r) => Boolean(Number(r.filled))).length;
      const wantedCovered = new Set(ofSlot.flatMap((r) => (r.wantedUnit ? [r.wantedUnit] : [])))
        .size;
      return {
        key,
        change: !prior
          ? "added"
          : !next
            ? "removed"
            : changedFields.length
              ? "changed"
              : "unchanged",
        changedFields,
        representations,
        withFiles,
        newlyWanted: !prior && next?.required ? Math.max(wantedUnits - wantedCovered, 0) : 0,
      };
    });
  const removedFiles = slots
    .filter((s) => s.change === "removed")
    .reduce((a, s) => a + s.withFiles, 0);
  // A label-only rename changes no placement, search or upgrade, so its files are not impacted.
  const touched = slots.filter(
    (s) =>
      s.change === "added" ||
      s.change === "removed" ||
      s.changedFields.some((field) => field !== "label")
  );
  return {
    area: "representation",
    before: { profileId: profile.id, slots: profile.slots.map((s) => s.key) },
    after: { profileId: profile.id, slots: input.slots.map((s) => s.key) },
    affectedEntities: { value: governedCount, confidence: "known" },
    existingFiles: { value: touched.reduce((a, s) => a + s.withFiles, 0), confidence: "known" },
    // Saving a profile moves no files; changed roots apply to future placements and renames only.
    estimatedOps: {
      hardlinkPreservingMoves: 0,
      crossDeviceCopies: 0,
      collisions: 0,
      confidence: "estimated",
    },
    estimatedDataMovementBytes: { value: 0, confidence: "estimated" },
    rollback: {
      possible: true,
      note:
        removedFiles === 0
          ? "Saving the previous slots restores the same configuration; no files are affected."
          : `${removedFiles} present file(s) belong to removed slots. Saving the profile deletes and moves nothing: those files stay on disk and their slot is no longer searched or upgraded until it exists again.`,
    },
    representation: {
      domain: profile.domain,
      governedItems: governedCount,
      slots,
      newlyWanted: slots.reduce((a, s) => a + s.newlyWanted, 0),
      filesInRemovedSlots: removedFiles,
    },
  };
}
