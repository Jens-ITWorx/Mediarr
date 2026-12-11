import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import {
  RepresentationAssignmentError,
  validateRepresentationAssignment,
  resolveVideoSlot,
  readVideoRootOverrides,
  type RepresentationProfileView,
} from "@mediarr/domain";

function conflict(message: ConstructorParameters<typeof AppError>[1]): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

/** DB-owned identity matching; no LIKE wildcard can include a similarly named owner. */
function belongsToItem(
  table: "grabs" | "acquisition_delays",
  kind: "movie" | "series",
  id: string
) {
  const ref = sql.ref(`${table}.resource_ref`);
  if (kind === "movie") return sql<boolean>`${ref} = ${`movie:${id}`}`;
  const seasonPrefix = `season:${id}:`;
  return sql<boolean>`(${ref} = ${`series:${id}`} OR substr(${ref}, 1, ${seasonPrefix.length}) = ${seasonPrefix}
    OR EXISTS (SELECT 1 FROM episodes WHERE episodes.series_identity_id = ${id}
      AND ${ref} = 'episode:' || episodes.identity_id))`;
}

/** Caller holds the configuration -> item writer locks. This only validates; it never migrates. */
export async function validateRepresentationAssignmentCompatibility(
  db: Db,
  kind: "movie" | "series",
  id: string,
  currentAssignment: string | null,
  nextAssignment: string | null,
  prospective: RepresentationProfileView | null,
  legacyArrPolicyOnly = false
): Promise<void> {
  const rows =
    kind === "movie"
      ? await db
          .selectFrom("movie_representations")
          .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
          .select([
            "movie_representations.slot_key",
            "movie_representations.root_folder_id",
            "movie_representations.quality_profile_id",
          ])
          .where("movie_editions.movie_identity_id", "=", id)
          .execute()
      : await db
          .selectFrom("episode_representations")
          .innerJoin(
            "episodes",
            "episodes.identity_id",
            "episode_representations.episode_identity_id"
          )
          .select([
            "episode_representations.slot_key",
            "episode_representations.root_folder_id",
            "episode_representations.quality_profile_id",
          ])
          .where("episodes.series_identity_id", "=", id)
          .execute();
  const overrides = await readVideoRootOverrides(db, { domain: kind, id });
  if (overrides.some((row) => row.pending_move_token)) conflict("VIDEO_ROOT_MOVE_PENDING");
  if (overrides.length && !prospective) conflict("VIDEO_ROOT_OVERRIDE_REQUIRES_SETUP");
  const slots = new Map(
    (
      await Promise.all(
        (prospective?.slots ?? []).map(
          async (slot) =>
            (await resolveVideoSlot(db, { domain: kind, id }, prospective!, slot.key)).slot
        )
      )
    ).map((slot) => [slot.key, slot])
  );
  for (const row of rows) {
    const slot = slots.get(row.slot_key);
    if (!slot)
      conflict(applicationMessage("apiMessage.an_existing_representation_slot_would_53f23cb2ac"));
    if (
      slot.rootFolderId !== row.root_folder_id ||
      slot.qualityProfileId !== row.quality_profile_id
    )
      conflict(applicationMessage("apiMessage.an_existing_representation_would_change_286b6333f0"));
  }

  const movieFiles = db
    .selectFrom("movie_edition_files")
    .innerJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
    .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
    .select("file_assets.id")
    .where("movie_editions.movie_identity_id", "=", id)
    .where("file_assets.missing_since", "is", null);
  const episodeFiles = db
    .selectFrom("episode_file_mappings")
    .innerJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
    .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
    .select("file_assets.id")
    .where("episodes.series_identity_id", "=", id)
    .where("file_assets.missing_since", "is", null);
  const unrepresented =
    kind === "movie"
      ? await movieFiles
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("movie_representation_files")
                  .innerJoin(
                    "movie_representations",
                    "movie_representations.id",
                    "movie_representation_files.representation_id"
                  )
                  .select("movie_representation_files.file_asset_id")
                  .whereRef(
                    "movie_representation_files.file_asset_id",
                    "=",
                    "movie_edition_files.file_asset_id"
                  )
                  .whereRef(
                    "movie_representations.edition_id",
                    "=",
                    "movie_edition_files.edition_id"
                  )
              )
            )
          )
          .limit(1)
          .executeTakeFirst()
      : await episodeFiles
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("episode_representation_files")
                  .innerJoin(
                    "episode_representations",
                    "episode_representations.id",
                    "episode_representation_files.representation_id"
                  )
                  .select("episode_representation_files.file_asset_id")
                  .whereRef(
                    "episode_representation_files.file_asset_id",
                    "=",
                    "episode_file_mappings.file_asset_id"
                  )
                  .whereRef(
                    "episode_representations.episode_identity_id",
                    "=",
                    "episode_file_mappings.episode_identity_id"
                  )
              )
            )
          )
          .limit(1)
          .executeTakeFirst();
  if (unrepresented && !(legacyArrPolicyOnly && currentAssignment === null && rows.length === 0 &&
      overrides.length === 0 && await preservesLegacyDefault(db, kind, prospective)))
    conflict(
      applicationMessage("apiMessage.existing_files_lack_representation_mappings_9f9ce8031b")
    );

  if (currentAssignment !== nextAssignment) {
    const grab = await db
      .selectFrom("grabs")
      .select("id")
      .where("status", "in", [
        "pending",
        "dispatching",
        "dispatch_unknown",
        "sent",
        "downloading",
        "completed",
        "reconciliation_required",
      ])
      .where(belongsToItem("grabs", kind, id))
      .limit(1)
      .executeTakeFirst();
    const delay = await db
      .selectFrom("acquisition_delays")
      .select("id")
      .where("state", "in", ["pending", "running"])
      .where(belongsToItem("acquisition_delays", kind, id))
      .limit(1)
      .executeTakeFirst();
    if (grab || delay)
      conflict(applicationMessage("apiMessage.active_or_unresolved_acquisition_work_d8fd059ed6"));
  }

  const placement = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "representation.placement")
    .executeTakeFirst();
  if (placement?.value === "merged") {
    const hasLiveFiles =
      kind === "movie"
        ? await movieFiles.limit(1).executeTakeFirst()
        : await episodeFiles.limit(1).executeTakeFirst();
    if (rows.length || hasLiveFiles) {
      let current: RepresentationProfileView | null | undefined;
      try {
        const currentId =
          currentAssignment ??
          (
            await db
              .selectFrom("representation_profiles")
              .select("id")
              .where("domain", "=", kind)
              .where("is_default", "=", 1)
              .executeTakeFirst()
          )?.id ??
          null;
        current = await validateRepresentationAssignment(db, kind, currentId);
      } catch (error) {
        if (!(error instanceof RepresentationAssignmentError)) throw error;
        conflict(
          applicationMessage("apiMessage.current_setup_configuration_is_invalid_44537cb34c")
        );
      }
      const currentRoot = current?.slots[0]
        ? (await resolveVideoSlot(db, { domain: kind, id }, current, current.slots[0].key)).roots
            .placementRootFolderId
        : null;
      const prospectiveRoot = prospective?.slots[0]
        ? (await resolveVideoSlot(db, { domain: kind, id }, prospective, prospective.slots[0].key))
            .roots.placementRootFolderId
        : null;
      if (currentRoot !== prospectiveRoot)
        conflict(applicationMessage("apiMessage.this_setup_would_change_the_33bb602f86"));
    }
  }
}

async function preservesLegacyDefault(
  db: Db, kind: "movie" | "series", prospective: RepresentationProfileView | null
): Promise<boolean> {
  const candidate = prospective?.slots[0];
  if (prospective?.slots.length !== 1 || candidate?.key !== "default" || !candidate.required)
    return false;
  const currentId = (await db.selectFrom("representation_profiles").select("id")
    .where("domain", "=", kind).where("is_default", "=", 1).executeTakeFirst())?.id;
  if (!currentId) return false;
  const current = await validateRepresentationAssignment(db, kind, currentId);
  const slot = current?.slots[0];
  if (current?.slots.length !== 1 || !slot) return false;
  return JSON.stringify({ ...slot, qualityProfileId: candidate.qualityProfileId }) === JSON.stringify(candidate);
}
