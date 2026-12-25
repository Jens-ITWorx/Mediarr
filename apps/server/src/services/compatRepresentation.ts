import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import {
  EpisodeRepresentationRepository,
  MovieRepresentationRepository,
  SeriesRepository,
  validateRepresentationAssignment,
  withRepresentationWrite,
  resolveVideoSlot,
  setSeriesSlotMonitoring,
  readSeriesSlotSeasons,
  type SeriesSlotSeasonSelection,
  type RepresentationSlot,
} from "@mediarr/domain";
import { SERVARR_HD_UHD_PROFILE } from "./representations.js";
import { representationSelectionError } from "./representationSelection.js";

/**
 * Servarr Compatibility Gateway representation binding (M20). A compat persona (Seerr HD /
 * Seerr 4K) maps to a representation slot. When it adds a movie/series it: assigns the built-in
 * "Servarr HD+UHD" profile (so the HD and UHD slots exist), then MONITORS its own slot's
 * representation row. Because the profile's slots are required=false, only monitored slots are
 * acquired — so the HD and UHD personas pursue their own representation and never touch the
 * other's file. A persona with a null slot (a plain single-representation setup) is a no-op here.
 */

export interface PersonaVariant {
  /** representation slot key this persona activates, e.g. "1080p" (HD) or "2160p" (UHD) */
  slotKey: string | null;
  label: string; // "HD" | "UHD"
}

/**
 * Profiles on which a persona's slot governs an item: the profile offers several slots and this
 * one among them. A single-slot profile (a library imported from Radarr/Sonarr) has nothing to
 * split, so every persona treats those items like unscoped items: any live file counts and
 * monitoring is the item's own flag.
 */
export async function personaScopedProfileIds(db: Db, slotKey: string | null): Promise<Set<string>> {
  if (!slotKey) return new Set();
  const rows = await db.selectFrom("representation_profiles").select(["id", "slots"]).execute();
  const scoped = new Set<string>();
  for (const row of rows) {
    try {
      const slots: unknown = JSON.parse(row.slots);
      if (Array.isArray(slots) && slots.length > 1 &&
          slots.some((slot) => (slot as { key?: unknown } | null)?.key === slotKey))
        scoped.add(row.id);
    } catch {
      // An unreadable profile scopes nothing.
    }
  }
  return scoped;
}

/** The item's profile when the persona's slot governs it, else null (unscoped). */
export async function personaProfileId(db: Db, profileId: string | null, slotKey: string | null): Promise<string | null> {
  if (!profileId || !slotKey) return null;
  return (await personaScopedProfileIds(db, slotKey)).has(profileId) ? profileId : null;
}

/** Called only under the shared configuration fence, then the item's row lock. */
async function activateSetup(
  db: Db,
  domain: "movie" | "series",
  identityId: string,
  slotKey: string
): Promise<RepresentationSlot> {
  const table = domain === "movie" ? "movies" : "series";
  let itemQuery = db
    .selectFrom(table)
    .select("representation_profile_id")
    .where("identity_id", "=", identityId);
  if (isPostgresDb(db)) itemQuery = itemQuery.forUpdate();
  const item = await itemQuery.executeTakeFirst();
  if (!item)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.media_item_not_found_ec9837be30"),
      404
    );
  let profileId = item.representation_profile_id;
  if (profileId === null) {
    const builtins = await db
      .selectFrom("representation_profiles")
      .select("id")
      .where("domain", "=", domain)
      .where("name", "=", SERVARR_HD_UHD_PROFILE)
      .execute();
    if (builtins.length !== 1)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.compatible_representation_setup_is_unavailable_199d475e9f"),
        409
      );
    profileId = builtins[0]!.id;
  }
  let profile;
  try {
    profile = await validateRepresentationAssignment(db, domain, profileId);
  } catch (error) {
    representationSelectionError(error);
  }
  const slot = profile?.slots.find((candidate) => candidate.key === slotKey);
  if (!slot)
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.current_representation_setup_does_not_ad9f96fa3d"),
      409
    );
  if (item.representation_profile_id === null) {
    await db
      .updateTable(table)
      .set({ representation_profile_id: profileId, updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .where("representation_profile_id", "is", null)
      .execute();
  }
  return (await resolveVideoSlot(db, { domain, id: identityId }, profile!, slot.key)).slot;
}

function requireMatchingBinding(
  row: { root_folder_id: string | null; quality_profile_id: string | null } | undefined,
  slot: RepresentationSlot
): void {
  if (
    row &&
    (row.root_folder_id !== slot.rootFolderId || row.quality_profile_id !== slot.qualityProfileId)
  )
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.existing_representation_differs_from_its_8e0aeb82cb"),
      409
    );
}

/** Activates the persona's slot for a movie: assign HD+UHD profile, monitor the slot. */
export async function activateMovieRepresentation(
  db: Db,
  movieIdentityId: string,
  variant: PersonaVariant
): Promise<void> {
  if (!variant.slotKey) return;
  const slotKey = variant.slotKey;
  await withRepresentationWrite(db, async (trx) => {
    const slot = await activateSetup(trx, "movie", movieIdentityId, slotKey);
    const edition = await trx
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieIdentityId)
      .orderBy("is_default", "desc")
      .orderBy("id")
      .executeTakeFirst();
    if (!edition)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.movie_edition_not_found_6dcfaa9764"),
        404
      );
    const existing = await trx
      .selectFrom("movie_representations")
      .select(["root_folder_id", "quality_profile_id"])
      .where("edition_id", "=", edition.id)
      .where("slot_key", "=", slotKey)
      .executeTakeFirst();
    requireMatchingBinding(existing, slot);
    const repId = await new MovieRepresentationRepository(trx).ensureSlot({
      editionId: edition.id,
      slotKey,
      rootFolderId: slot.rootFolderId,
      qualityProfileId: slot.qualityProfileId,
      monitored: true,
    });
    await trx
      .updateTable("movie_representations")
      .set({ monitored: 1, updated_at: nowIso() })
      .where("id", "=", repId)
      .execute();
  });
}

/** Activate every current episode atomically, preserving compatible existing bindings and files. */
export async function activateSeriesRepresentation(
  db: Db,
  seriesIdentityId: string,
  variant: PersonaVariant,
  seasons?: readonly SeriesSlotSeasonSelection[]
): Promise<void> {
  return setSeriesRepresentationMonitoring(db, seriesIdentityId, variant, true, seasons);
}
/** Apply only the persona's desired state; a negative action never opens shared admission. */
export async function setSeriesRepresentationMonitoring(
  db: Db,
  seriesIdentityId: string,
  variant: PersonaVariant,
  enabled: boolean,
  seasons?: readonly SeriesSlotSeasonSelection[]
): Promise<void> {
  if (!variant.slotKey) return;
  const slotKey = variant.slotKey;
  await withRepresentationWrite(db, async (trx) => {
    const slot = await activateSetup(trx, "series", seriesIdentityId, slotKey);
    await setSeriesSlotMonitoring(trx, seriesIdentityId, slotKey, enabled, undefined, seasons);
    const selection = (await readSeriesSlotSeasons(trx, [seriesIdentityId]))
      .get(seriesIdentityId)
      ?.get(slotKey);
    const episodeReps = new EpisodeRepresentationRepository(trx);
    const aggregate = await new SeriesRepository(trx).get(seriesIdentityId);
    for (const season of aggregate?.seasons ?? []) {
      const monitored = enabled && (selection?.get(season.seasonNumber) ?? season.monitored);
      for (const episode of season.episodes) {
        const existing = await trx
          .selectFrom("episode_representations")
          .select(["root_folder_id", "quality_profile_id"])
          .where("episode_identity_id", "=", episode.identityId)
          .where("slot_key", "=", slotKey)
          .executeTakeFirst();
        requireMatchingBinding(existing, slot);
        const repId = await episodeReps.ensureSlot({
          episodeIdentityId: episode.identityId,
          slotKey,
          rootFolderId: slot.rootFolderId,
          qualityProfileId: slot.qualityProfileId,
          monitored,
        });
        await trx
          .updateTable("episode_representations")
          .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
          .where("id", "=", repId)
          .where("monitored", "!=", monitored ? 1 : 0)
          .execute();
      }
    }
  });
}
