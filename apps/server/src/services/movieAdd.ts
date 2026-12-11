import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db, MovieMinimumAvailability } from "@mediarr/database";
import { IdentityRepository, MovieRepository } from "@mediarr/domain";
import { setTags } from "./compat.js";
import { validateReviewedAddTags, type AddLibraryTagsSelection } from "./library-tags.js";
import {
  validateReviewedRepresentationSelection,
  type RepresentationSelection,
} from "./representationSelection.js";

export type MovieAddInput = RepresentationSelection &
  AddLibraryTagsSelection & {
    title: string;
    year?: number | undefined;
    monitored: boolean;
    minimumAvailability?: MovieMinimumAvailability | undefined;
    /** TMDB id — recorded as an alias, never as the identity */
    tmdbId?: string | undefined;
  };

/**
 * The canonical film add used by the Add dialog's `POST /movies`.
 * Must run inside `withRepresentationWrite`: the TMDB alias is re-checked under that lock, an
 * existing film with the alias is returned instead of a second one, and an alias that maps to more
 * than one identity (or to something that is not a film) is a 409 — never a guess.
 */
export async function addMovieInTransaction(
  trx: Db,
  body: MovieAddInput
): Promise<{ id: string; existed: boolean }> {
  const identities = new IdentityRepository(trx);
  if (body.tmdbId) {
    const known = await identities.findByExternalAlias("tmdb", "movie", body.tmdbId);
    if (known.length > 1)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_provider_identity_maps_to_5bf355b413"),
        409
      );
    if (known[0]) {
      const current = await trx
        .selectFrom("movies")
        .select("identity_id")
        .where("identity_id", "=", known[0])
        .executeTakeFirst();
      if (!current)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.the_provider_alias_does_not_2c063f2c95"),
          409
        );
      return { id: current.identity_id, existed: true };
    }
  }
  await validateReviewedRepresentationSelection(trx, "movie", body);
  await validateReviewedAddTags(trx, body);
  const id = await new MovieRepository(trx).create({
    title: body.title,
    ...(body.year !== undefined ? { year: body.year } : {}),
    monitored: body.monitored,
    representationProfileId: body.representationProfileId ?? null,
  });
  if (body.minimumAvailability)
    await trx
      .updateTable("movies")
      .set({ minimum_availability: body.minimumAvailability })
      .where("identity_id", "=", id)
      .execute();
  if (body.tmdbId) {
    const { conflictId } = await identities.setExternalAlias(id, {
      provider: "tmdb",
      namespace: "movie",
      value: body.tmdbId,
    });
    // another writer gave the alias to a different identity meanwhile: roll the add back
    if (conflictId)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_provider_identity_maps_to_5bf355b413"),
        409
      );
  }
  if (body.tagIds !== undefined) await setTags(trx, `movie:${id}`, body.tagIds);
  return { id, existed: false };
}
