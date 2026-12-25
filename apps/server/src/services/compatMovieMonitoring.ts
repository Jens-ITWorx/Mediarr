import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { activateMovieRepresentation, personaScopedProfileIds, type PersonaVariant } from "./compatRepresentation.js";

type MovieMonitorRow = {
  identity_id: string;
  representation_profile_id: string | null;
  monitored: number;
};

/** Same default-edition/explicit-row precedence as acquisition. The list uses bounded batch reads. */
export async function moviePersonaMonitoring(
  db: Db,
  rows: readonly MovieMonitorRow[],
  slotKey: string | null
): Promise<Map<string, boolean>> {
  const result = new Map(rows.map((row) => [row.identity_id, row.monitored === 1]));
  const scopedProfiles = await personaScopedProfileIds(db, slotKey);
  const scoped = slotKey
    ? rows.filter((row) => row.representation_profile_id !== null && scopedProfiles.has(row.representation_profile_id))
    : [];
  if (!slotKey || !scoped.length) return result;
  const editions = await db
    .selectFrom("movie_editions")
    .select(["id", "movie_identity_id"])
    .where(
      "movie_identity_id",
      "in",
      scoped.map((row) => row.identity_id)
    )
    .orderBy("is_default", "desc")
    .orderBy("id")
    .execute();
  const primary = new Map<string, string>();
  for (const edition of editions)
    if (!primary.has(edition.movie_identity_id)) primary.set(edition.movie_identity_id, edition.id);
  const ids = [...primary.values()];
  const representations = ids.length
    ? await db
        .selectFrom("movie_representations")
        .select(["edition_id", "monitored"])
        .where("edition_id", "in", ids)
        .where("slot_key", "=", slotKey)
        .execute()
    : [];
  const explicit = new Map(representations.map((row) => [row.edition_id, row.monitored === 1]));
  const profiles = new Map(
    (await new RepresentationProfileRepository(db).list("movie")).map((profile) => [
      profile.id,
      profile,
    ])
  );
  for (const row of scoped) {
    const edition = primary.get(row.identity_id);
    const selected =
      edition && explicit.has(edition)
        ? explicit.get(edition)!
        : profiles.get(row.representation_profile_id!)?.slots.find((slot) => slot.key === slotKey)
            ?.required === true;
    result.set(row.identity_id, row.monitored === 1 && selected);
  }
  return result;
}

/** Caller holds configuration→item write order. Unmonitoring a persona preserves its sibling. */
export async function setMoviePersonaMonitoring(
  db: Db,
  identityId: string,
  variant: PersonaVariant,
  monitored: boolean,
  initialize = false
): Promise<void> {
  let query = db
    .selectFrom("movies")
    .select(["representation_profile_id"])
    .where("identity_id", "=", identityId);
  if (isPostgresDb(db)) query = query.forUpdate();
  const movie = await query.executeTakeFirst();
  if (!movie)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
      404
    );
  const singleSlot = movie.representation_profile_id !== null &&
    !(await personaScopedProfileIds(db, variant.slotKey)).has(movie.representation_profile_id);
  if (!variant.slotKey || singleSlot || (!initialize && !movie.representation_profile_id)) {
    await db
      .updateTable("movies")
      .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .execute();
    return;
  }
  await activateMovieRepresentation(db, identityId, variant);
  if (monitored) {
    await db
      .updateTable("movies")
      .set({ monitored: 1, updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .execute();
  } else {
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", identityId)
      .orderBy("is_default", "desc")
      .orderBy("id")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("movie_representations")
      .set({ monitored: 0, updated_at: nowIso() })
      .where("edition_id", "=", edition.id)
      .where("slot_key", "=", variant.slotKey)
      .execute();
  }
}
