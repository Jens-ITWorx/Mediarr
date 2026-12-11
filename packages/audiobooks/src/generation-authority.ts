import { createHash } from "node:crypto";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { getBookWorkSeriesMetadata } from "@mediarr/domain";
import { audiobookMaterialBindingRows, AudiobookFulfillmentConflict } from "./fulfillment.js";
import { getAudiobookChapterMetadata } from "./chapter-metadata.js";

export const generationDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const MAX_GENERATION_AUTHORITY_BYTES = 32_768;
export const cellBytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
export const boundedCell = (db: Db, column: string, max: number) =>
  sql<
    string | null
  >`case when ${cellBytes(db, column)} <= ${max} then ${sql.ref(column)} else null end`;

/** The complete naming/generation authority, excluding operational monitoring and timestamps. */
export async function readGenerationAuthority(db: Db, editionId: string) {
  let eq = db
    .selectFrom("audiobook_editions")
    .select([
      "identity_id",
      "work_identity_id",
      "subtitle",
      "language",
      "abridged",
      "publisher",
      "publication_date",
      "isbn",
      "total_duration_seconds",
      "expected_part_count",
      "quality_profile_id",
      "manual_locks",
    ])
    .where("identity_id", "=", editionId);
  for (const c of [
    "identity_id",
    "work_identity_id",
    "subtitle",
    "language",
    "publisher",
    "publication_date",
    "isbn",
    "quality_profile_id",
    "manual_locks",
  ])
    eq = eq.where(cellBytes(db, c), "<=", 8192);
  const edition = await eq.executeTakeFirst();
  if (!edition)
    throw new AudiobookFulfillmentConflict(
      "Generation authority is unavailable or exceeds its safe limit"
    );
  let wq = db
    .selectFrom("works")
    .select([
      "identity_id",
      "author_identity_id",
      "title",
      "series_name",
      "series_position",
      "first_published_year",
    ])
    .where("identity_id", "=", edition.work_identity_id);
  for (const c of ["identity_id", "author_identity_id", "title", "series_name"])
    wq = wq.where(cellBytes(db, c), "<=", 8192);
  const work = await wq.executeTakeFirst();
  if (!work)
    throw new AudiobookFulfillmentConflict(
      "Generation authority is unavailable or exceeds its safe limit"
    );
  let aq = db
    .selectFrom("authors")
    .select(["identity_id", "name", "sort_name"])
    .where("identity_id", "=", work.author_identity_id);
  for (const c of ["identity_id", "name", "sort_name"]) aq = aq.where(cellBytes(db, c), "<=", 8192);
  const author = await aq.executeTakeFirst();
  if (!author)
    throw new AudiobookFulfillmentConflict(
      "Generation authority is unavailable or exceeds its safe limit"
    );
  const kinds = await db
    .selectFrom("media_identities")
    .select(["id", "kind"])
    .where("id", "in", [editionId, work.identity_id, author.identity_id])
    .where("kind", "in", ["audiobook-edition", "work", "author"])
    .orderBy("id")
    .execute();
  if (
    kinds.length !== 3 ||
    !kinds.some((r) => r.id === editionId && r.kind === "audiobook-edition") ||
    !kinds.some((r) => r.id === work.identity_id && r.kind === "work") ||
    !kinds.some((r) => r.id === author.identity_id && r.kind === "author")
  )
    throw new AudiobookFulfillmentConflict("Generation parent identities changed");
  const narratorRows = await db
    .selectFrom("audiobook_narrators")
    .select([boundedCell(db, "name", 4096).as("name"), "position"])
    .where("edition_identity_id", "=", editionId)
    .orderBy("position")
    .limit(129)
    .execute();
  if (
    narratorRows.length > 128 ||
    narratorRows.some((r) => r.name === null) ||
    new Set(narratorRows.map((r) => r.position)).size !== narratorRows.length
  )
    throw new AudiobookFulfillmentConflict("Generation narrator evidence exceeds its safe limit");
  const narrators = narratorRows.map((r) => r.name!);
  const binding = JSON.stringify({
    ...audiobookMaterialBindingRows({ edition, work, author }),
    kinds,
    narrators,
  });
  const chapters = (await getAudiobookChapterMetadata(db, editionId)).chapters;
  const seriesRevision = (await getBookWorkSeriesMetadata(db, work.identity_id)).revision;
  const evidence = { binding, seriesRevision, chapters };
  if (Buffer.byteLength(JSON.stringify(evidence)) > MAX_GENERATION_AUTHORITY_BYTES)
    throw new AudiobookFulfillmentConflict("Generation authority exceeds its safe limit");
  return { ...evidence, revision: generationDigest(evidence), edition, work, author, narrators };
}
