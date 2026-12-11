import { createHash } from "node:crypto";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  sql,
  type Db,
  type AudiobookEditionsTable,
  type WorksTable,
  type AuthorsTable,
} from "@mediarr/database";
import { audiobookMaterialBindingRows } from "./fulfillment.js";
import { getAudiobookEditionIdentityMetadata } from "./edition-identity-metadata.js";
import { AudiobookEditionIdentityError } from "./repository.js";

export class AudiobookAcquisitionMaterialError extends Error {
  constructor() {
    super("Audiobook acquisition material is unavailable or invalid.");
    this.name = "AudiobookAcquisitionMaterialError";
  }
}

export interface AudiobookAcquisitionMaterial {
  editionId: string;
  workId: string;
  authorId: string;
  qualityProfileId: string | null;
  monitored: boolean;
  materialBindingSha256: string;
}

type Edition = Pick<
  AudiobookEditionsTable,
  | "identity_id"
  | "work_identity_id"
  | "subtitle"
  | "language"
  | "abridged"
  | "publisher"
  | "publication_date"
  | "isbn"
  | "total_duration_seconds"
  | "expected_part_count"
  | "quality_profile_id"
  | "manual_locks"
  | "monitored"
>;
type Work = Pick<
  WorksTable,
  | "identity_id"
  | "author_identity_id"
  | "title"
  | "series_name"
  | "series_position"
  | "first_published_year"
  | "monitored"
>;
type Author = Pick<AuthorsTable, "identity_id" | "name" | "sort_name" | "monitored">;
const invalid = () => new AudiobookAcquisitionMaterialError();
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const nullableText = (value: unknown) => value === null || typeof value === "string";
const nullableNumber = (value: unknown) =>
  value === null || (typeof value === "number" && Number.isFinite(value));

async function snapshot(db: Db, editionId: string): Promise<AudiobookAcquisitionMaterial> {
  // CASE guards apply in the hydrating SELECT, including corrupt SQLite numeric/text cells.
  const bytes = (column: string) =>
    isPostgresDb(db)
      ? sql<number>`octet_length(coalesce(cast(${sql.ref(column)} as text), ''))`
      : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
  const bounded = <T>(column: string, limit: number) =>
    sql<T>`case when ${bytes(column)} <= ${limit} then ${sql.ref(column)} else null end`;
  const edition = await db
    .selectFrom("audiobook_editions")
    .select([
      bounded<Edition["identity_id"]>("identity_id", 36).as("identity_id"),
      bounded<Edition["work_identity_id"]>("work_identity_id", 36).as("work_identity_id"),
      bounded<Edition["subtitle"]>("subtitle", 8192).as("subtitle"),
      bounded<Edition["language"]>("language", 8192).as("language"),
      bounded<Edition["abridged"]>("abridged", 64).as("abridged"),
      bounded<Edition["publisher"]>("publisher", 8192).as("publisher"),
      bounded<Edition["publication_date"]>("publication_date", 64).as("publication_date"),
      bounded<Edition["isbn"]>("isbn", 64).as("isbn"),
      bounded<Edition["total_duration_seconds"]>("total_duration_seconds", 64).as(
        "total_duration_seconds"
      ),
      bounded<Edition["expected_part_count"]>("expected_part_count", 64).as("expected_part_count"),
      bounded<Edition["quality_profile_id"]>("quality_profile_id", 36).as("quality_profile_id"),
      bounded<Edition["manual_locks"]>("manual_locks", 2048).as("manual_locks"),
      bounded<Edition["monitored"]>("monitored", 64).as("monitored"),
      sql<number>`case when ${bytes("identity_id")} <= 36 and ${bytes("work_identity_id")} <= 36
      and ${bytes("subtitle")} <= 8192 and ${bytes("language")} <= 8192
      and ${bytes("abridged")} <= 64 and ${bytes("publisher")} <= 8192
      and ${bytes("publication_date")} <= 64 and ${bytes("isbn")} <= 64
      and ${bytes("total_duration_seconds")} <= 64 and ${bytes("expected_part_count")} <= 64
      and ${bytes("quality_profile_id")} <= 36 and ${bytes("manual_locks")} <= 2048
      and ${bytes("monitored")} <= 64 then 1 else 0 end`.as("withinLimits"),
    ])
    .where("identity_id", "=", editionId)
    .executeTakeFirst();
  if (
    !edition ||
    edition.withinLimits !== 1 ||
    edition.identity_id !== editionId ||
    !uuid(edition.identity_id) ||
    !uuid(edition.work_identity_id) ||
    ![0, 1].includes(edition.monitored) ||
    ![null, 0, 1].includes(edition.abridged) ||
    ![
      edition.subtitle,
      edition.language,
      edition.publisher,
      edition.publication_date,
      edition.isbn,
    ].every(nullableText) ||
    typeof edition.manual_locks !== "string" ||
    !(edition.quality_profile_id === null || uuid(edition.quality_profile_id)) ||
    !nullableNumber(edition.total_duration_seconds) ||
    !(
      edition.expected_part_count === null ||
      (Number.isSafeInteger(edition.expected_part_count) &&
        edition.expected_part_count >= 1 &&
        edition.expected_part_count <= 4096)
    )
  )
    throw invalid();

  const work = await db
    .selectFrom("works")
    .select([
      bounded<Work["identity_id"]>("identity_id", 36).as("identity_id"),
      bounded<Work["author_identity_id"]>("author_identity_id", 36).as("author_identity_id"),
      bounded<Work["title"]>("title", 8192).as("title"),
      bounded<Work["series_name"]>("series_name", 8192).as("series_name"),
      bounded<Work["series_position"]>("series_position", 64).as("series_position"),
      bounded<Work["first_published_year"]>("first_published_year", 64).as("first_published_year"),
      bounded<Work["monitored"]>("monitored", 64).as("monitored"),
      sql<number>`case when ${bytes("identity_id")} <= 36 and ${bytes("author_identity_id")} <= 36
      and ${bytes("title")} <= 8192 and ${bytes("series_name")} <= 8192
      and ${bytes("series_position")} <= 64 and ${bytes("first_published_year")} <= 64
      and ${bytes("monitored")} <= 64 then 1 else 0 end`.as("withinLimits"),
    ])
    .where("identity_id", "=", edition.work_identity_id)
    .executeTakeFirst();
  if (
    !work ||
    work.withinLimits !== 1 ||
    work.identity_id !== edition.work_identity_id ||
    !uuid(work.identity_id) ||
    !uuid(work.author_identity_id) ||
    typeof work.title !== "string" ||
    !nullableText(work.series_name) ||
    !nullableNumber(work.series_position) ||
    !nullableNumber(work.first_published_year) ||
    ![0, 1].includes(work.monitored)
  )
    throw invalid();

  const author = await db
    .selectFrom("authors")
    .select([
      bounded<Author["identity_id"]>("identity_id", 36).as("identity_id"),
      bounded<Author["name"]>("name", 8192).as("name"),
      bounded<Author["sort_name"]>("sort_name", 8192).as("sort_name"),
      bounded<Author["monitored"]>("monitored", 64).as("monitored"),
      sql<number>`case when ${bytes("identity_id")} <= 36 and ${bytes("name")} <= 8192
      and ${bytes("sort_name")} <= 8192 and ${bytes("monitored")} <= 64
      then 1 else 0 end`.as("withinLimits"),
    ])
    .where("identity_id", "=", work.author_identity_id)
    .executeTakeFirst();
  if (
    !author ||
    author.withinLimits !== 1 ||
    author.identity_id !== work.author_identity_id ||
    !uuid(author.identity_id) ||
    typeof author.name !== "string" ||
    typeof author.sort_name !== "string" ||
    ![0, 1].includes(author.monitored)
  )
    throw invalid();

  const kinds = await db
    .selectFrom("media_identities")
    .select([bounded<string>("id", 36).as("id"), bounded<string>("kind", 32).as("kind")])
    .where("id", "in", [editionId, work.identity_id, author.identity_id])
    .orderBy("id")
    .execute();
  if (
    kinds.length !== 3 ||
    !kinds.some((row) => row.id === editionId && row.kind === "audiobook-edition") ||
    !kinds.some((row) => row.id === work.identity_id && row.kind === "work") ||
    !kinds.some((row) => row.id === author.identity_id && row.kind === "author")
  )
    throw invalid();

  let identity: Awaited<ReturnType<typeof getAudiobookEditionIdentityMetadata>>;
  try {
    identity = await getAudiobookEditionIdentityMetadata(db, editionId);
  } catch (error) {
    if (error instanceof AudiobookEditionIdentityError) throw invalid();
    throw error;
  }
  if (identity.editionId !== editionId || identity.workIdentityId !== work.identity_id)
    throw invalid();
  const binding = JSON.stringify({
    ...audiobookMaterialBindingRows({ edition, work, author }),
    kinds,
    narrators: identity.narrators,
  });
  return {
    editionId,
    workId: work.identity_id,
    authorId: author.identity_id,
    qualityProfileId: edition.quality_profile_id,
    monitored: edition.monitored === 1 && work.monitored === 1 && author.monitored === 1,
    materialBindingSha256: createHash("sha256").update(binding).digest("hex"),
  };
}

export async function readAudiobookAcquisitionMaterial(
  db: Db,
  editionId: string
): Promise<AudiobookAcquisitionMaterial> {
  if (!uuid(editionId)) throw invalid();
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) throw invalid();
    return snapshot(db, editionId);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => snapshot(trx, editionId));
}
