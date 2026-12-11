import { AppError, ErrorCode } from "@mediarr/contracts";
import { isDeepStrictEqual } from "node:util";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { RepresentationProfileRepository, resolveVideoSlot, withRepresentationWrite } from "@mediarr/domain";
import { radarrLibraryBindings } from "./radarrLibraryBindings.js";
import { qualityProfileNumericIdsFor } from "./compat.js";
import { captureMigrationScope } from "./migrationScope.js";
import type { TakeoverState } from "./migrationTakeover.js";

interface LibraryMovieRequest {
  tmdbId: number;
  title: string;
  year?: number;
  monitored?: boolean;
  rootFolderPath?: string;
  minimumAvailability?: string;
  addOptions?: { searchForMovie?: boolean };
  tags?: number[];
}

/** The mode read and compare-and-swap share the transaction that creates the movie and its alias. */
export async function reviewLibraryIntake(
  trx: Db, body: LibraryMovieRequest, quality: string | null, root: string
) {
  const key = "migration.takeover.state";
  let query = trx.selectFrom("app_settings").select("value").where("key", "=", key);
  if (isPostgresDb(trx)) query = query.forUpdate();
  const before = await query.executeTakeFirst();
  const state = before && JSON.parse(before.value) as TakeoverState;
  const deny = await trx.selectFrom("app_settings").select("value")
    .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
  if ((!state || state.mode === "full") && deny?.value !== "1") return null;
  const scope = state?.scope;
  const reviewed = scope?.newMovie;
  if (!before || state?.mode !== "partial" || deny?.value !== "1" || !scope || !reviewed ||
      scope.version !== 2 || scope.domain !== "movie" || scope.roots.length !== 1 ||
      scope.roots[0]?.path !== root || body.rootFolderPath !== root ||
      body.tmdbId !== reviewed.tmdbId || body.title !== reviewed.title || body.year !== reviewed.year ||
      body.minimumAvailability !== "released" || body.addOptions?.searchForMovie !== true ||
      body.monitored !== true || (body.tags?.length ?? 0) > 0 || quality !== reviewed.qualityProfileId)
    throw new AppError(ErrorCode.EFFECT_DENIED, "This request is outside the reviewed movie intake.", 503);
  const { tmdbId, title, year, qualityProfileId, representationProfileId } = reviewed;
  const current = await captureMigrationScope(trx, {
    domain: "movie", version: 2, rootFolderIds: scope.rootFolderIds,
    newMovie: { tmdbId, title, year, qualityProfileId, representationProfileId },
  }, { configuredLibraryRoots: { movie: root } });
  if (!isDeepStrictEqual(scope, current))
    throw new AppError(ErrorCode.CONFLICT, "The reviewed movie intake has changed.", 409);
  return async (resourceRef: string) => {
    const pinned = await captureMigrationScope(trx, {
      version: 2, domain: "movie", rootFolderIds: scope.rootFolderIds,
      selections: [{ resourceRef, slotKey: "default" }],
    });
    if (!isDeepStrictEqual(pinned.roots, scope.roots) ||
        pinned.resourcePins?.[0]?.profileId !== representationProfileId)
      throw new AppError(ErrorCode.CONFLICT, "The movie no longer matches its reviewed profile or root.", 409);
    const updatedAt = nowIso();
    const next = { ...state, version: state.version + 1, updatedAt, scope: pinned };
    const changed = await trx.updateTable("app_settings")
      .set({ value: JSON.stringify(next), updated_at: updatedAt })
      .where("key", "=", key).where("value", "=", before.value).returning("key").executeTakeFirst();
    if (!changed) throw new AppError(ErrorCode.CONFLICT, "The takeover state changed during intake.", 409);
  };
}

export function radarrLibraryQualityProfiles(db: Db, root: string) {
  return withRepresentationWrite(db, async trx => {
    const { bindings } = await radarrLibraryBindings(trx, root);
    const policies = await trx.selectFrom("quality_profiles").select(["id", "name"])
      .orderBy("name").execute();
    const choices = policies.filter(policy => bindings.get(policy.id));
    const ids = await qualityProfileNumericIdsFor(trx, choices.map(policy => policy.id));
    return choices.map(policy => ({ id: ids.get(policy.id)!, name: policy.name }));
  });
}

/** Called under the representation configuration lock in the movie add/edit transaction. */
export async function bindRadarrLibraryProfile(
  trx: Db, identityId: string, quality: string | null, root: string, requestedRoot?: string
) {
  const { directory, bindings } = await radarrLibraryBindings(trx, root);
  const profileId = quality && bindings.get(quality);
  if (!profileId || !directory || (requestedRoot !== undefined && requestedRoot !== root))
    throw new AppError(ErrorCode.CONFLICT, "Choose a unique single-slot movie profile at the library root.", 409);
  const movie = await trx.selectFrom("movies").select("representation_profile_id")
    .where("identity_id", "=", identityId).executeTakeFirstOrThrow();
  if (movie.representation_profile_id && movie.representation_profile_id !== profileId)
    throw new AppError(ErrorCode.CONFLICT, "This movie already has another representation profile.", 409);
  const profile = await new RepresentationProfileRepository(trx).get(profileId);
  if (!profile) throw new AppError(ErrorCode.CONFLICT, "The library profile is unavailable.", 409);
  if (!movie.representation_profile_id)
    await trx.updateTable("movies").set({ representation_profile_id: profileId, updated_at: nowIso() })
      .where("identity_id", "=", identityId).execute();
  const { slot, roots } = await resolveVideoSlot(trx, { domain: "movie", id: identityId }, profile, "default");
  if (roots.placementRootFolderId !== directory.id || slot.qualityProfileId !== quality)
    throw new AppError(ErrorCode.CONFLICT, "This movie has a different effective destination or quality.", 409);
}
