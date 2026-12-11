import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { RepresentationProfileRepository, resolveVideoSlot, withRepresentationWrite } from "@mediarr/domain";
import { qualityProfileNumericIdsFor } from "./compat.js";
import { sonarrLibraryBindings } from "./sonarrLibraryBindings.js";

export function sonarrLibraryQualityProfiles(db: Db, root: string) {
  return withRepresentationWrite(db, async trx => {
    const { bindings } = await sonarrLibraryBindings(trx, root);
    const policies = await trx.selectFrom("quality_profiles").select(["id", "name"])
      .orderBy("name").execute();
    const choices = policies.filter(policy => bindings.get(policy.id));
    const ids = await qualityProfileNumericIdsFor(trx, choices.map(policy => policy.id));
    return choices.map(policy => ({ id: ids.get(policy.id)!, name: policy.name }));
  });
}

/** Called under the representation configuration lock in the series add transaction. */
export async function bindSonarrLibraryProfile(
  trx: Db, identityId: string, quality: string | null, root: string, requestedRoot?: string
) {
  const { directory, bindings } = await sonarrLibraryBindings(trx, root);
  const profileId = quality && bindings.get(quality);
  if (!profileId || !directory || (requestedRoot !== undefined && requestedRoot !== root))
    throw new AppError(ErrorCode.CONFLICT, "Choose a unique single-slot series profile at the library root.", 409);
  const series = await trx.selectFrom("series").select("representation_profile_id")
    .where("identity_id", "=", identityId).executeTakeFirstOrThrow();
  if (series.representation_profile_id && series.representation_profile_id !== profileId)
    throw new AppError(ErrorCode.CONFLICT, "This series already has another representation profile.", 409);
  const profile = await new RepresentationProfileRepository(trx).get(profileId);
  if (!profile) throw new AppError(ErrorCode.CONFLICT, "The library profile is unavailable.", 409);
  if (!series.representation_profile_id)
    await trx.updateTable("series").set({ representation_profile_id: profileId, updated_at: nowIso() })
      .where("identity_id", "=", identityId).execute();
  const { slot, roots } = await resolveVideoSlot(trx, { domain: "series", id: identityId }, profile, "default");
  if (roots.placementRootFolderId !== directory.id || slot.qualityProfileId !== quality)
    throw new AppError(ErrorCode.CONFLICT, "This series has a different effective destination or quality.", 409);
}
