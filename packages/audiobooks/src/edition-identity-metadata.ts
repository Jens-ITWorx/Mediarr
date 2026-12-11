import { createHash } from "node:crypto";
import {
  AUDIOBOOK_IDENTITY_FIELDS,
  parseAudiobookEditionIdentityChanges,
} from "@mediarr/contracts";
import {
  isPostgresDb,
  lockBookIsbnWrite,
  BookIsbnWriteError,
  nowIso,
  sql,
  type Db,
} from "@mediarr/database";
import { lockAudiobookImportParents } from "./fulfillment.js";
import { assertAudiobookMetadataImportsWritable } from "./metadata-import-readiness.js";
import {
  AudiobookRepository,
  AudiobookEditionIdentityError,
  isAudiobookIdentityContention,
} from "./repository.js";

export interface AudiobookEditionIdentityMetadata {
  editionId: string;
  workIdentityId: string;
  narrators: string[];
  language: string | null;
  abridged: boolean | null;
  locks: { narrators: boolean; language: boolean; abridged: boolean };
  revision: string;
}
const uuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const fields = new Set([
  "title",
  "subtitle",
  "narrators",
  "language",
  "abridged",
  "publisher",
  "publicationDate",
  "isbn",
  "seriesName",
  "seriesPosition",
]);
const unavailable = () => new AudiobookEditionIdentityError();
const bytes = (db: Db, c: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(c)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(c)}, '') as blob))`;
const bounded = (db: Db, c: string, max: number) =>
  sql<string | null>`case when ${bytes(db, c)} <= ${max} then ${sql.ref(c)} else null end`;
const revision = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pending = () =>
  new AudiobookEditionIdentityError(
    "Finish or review pending Audiobook import recovery before changing Edition identity metadata.",
    409,
    "import-recovery-pending"
  );
const collision = () =>
  new AudiobookEditionIdentityError(
    "Another Edition already has this narrator, language and abridgement identity. No merge was performed.",
    409,
    "duplicate-edition"
  );

async function snapshot(db: Db, editionId: string) {
  const row = await db
    .selectFrom("audiobook_editions")
    .select([
      bounded(db, "identity_id", 36).as("id"),
      bounded(db, "work_identity_id", 36).as("workId"),
      bounded(db, "language", 8192).as("language"),
      "abridged",
      bounded(db, "manual_locks", 2048).as("manualLocks"),
      sql<number>`case when ${bytes(db, "language")} <= 8192 and ${bytes(db, "manual_locks")} <= 2048 then 1 else 0 end`.as(
        "withinLimit"
      ),
    ])
    .where("identity_id", "=", editionId)
    .executeTakeFirst();
  if (!row) throw new AudiobookEditionIdentityError("Audiobook Edition not found", 404);
  if (
    row.id !== editionId ||
    !uuid(row.id) ||
    !uuid(row.workId) ||
    row.withinLimit !== 1 ||
    row.manualLocks === null ||
    ![null, 0, 1].includes(row.abridged)
  )
    throw unavailable();
  let locks: string[];
  try {
    const value: unknown = JSON.parse(row.manualLocks);
    if (
      !Array.isArray(value) ||
      value.length > fields.size ||
      value.some((v) => typeof v !== "string" || !fields.has(v)) ||
      new Set(value).size !== value.length
    )
      throw unavailable();
    locks = value;
  } catch {
    throw unavailable();
  }
  const narratorRows = await new AudiobookRepository(db).identityNarratorRows(editionId);
  const work = await db
    .selectFrom("works")
    .select([
      bounded(db, "author_identity_id", 36).as("authorId"),
      bounded(db, "title", 8192).as("title"),
      bounded(db, "series_name", 8192).as("seriesName"),
      "series_position",
      "first_published_year",
      sql<number>`case when ${bytes(db, "title")} <= 8192 and ${bytes(db, "series_name")} <= 8192 then 1 else 0 end`.as(
        "withinLimit"
      ),
    ])
    .where("identity_id", "=", row.workId)
    .executeTakeFirst();
  if (!work || !uuid(work.authorId) || work.title === null || work.withinLimit !== 1)
    throw unavailable();
  const author = await db
    .selectFrom("authors")
    .select([
      bounded(db, "name", 8192).as("name"),
      bounded(db, "sort_name", 8192).as("sortName"),
      sql<number>`case when ${bytes(db, "name")} <= 8192 and ${bytes(db, "sort_name")} <= 8192 then 1 else 0 end`.as(
        "withinLimit"
      ),
    ])
    .where("identity_id", "=", work.authorId)
    .executeTakeFirst();
  if (!author || author.name === null || author.withinLimit !== 1) throw unavailable();
  const kinds = await db
    .selectFrom("media_identities")
    .select(["id", bounded(db, "kind", 32).as("kind")])
    .where("id", "in", [editionId, row.workId, work.authorId])
    .orderBy("id")
    .execute();
  if (
    kinds.length !== 3 ||
    !kinds.some((r) => r.id === editionId && r.kind === "audiobook-edition") ||
    !kinds.some((r) => r.id === row.workId && r.kind === "work") ||
    !kinds.some((r) => r.id === work.authorId && r.kind === "author")
  )
    throw unavailable();
  const evidence = {
    editionId,
    workIdentityId: row.workId,
    authorId: work.authorId,
    language: row.language,
    abridged: row.abridged,
    narratorRows,
    manualLocks: row.manualLocks,
    canonical: {
      title: work.title,
      seriesName: work.seriesName,
      seriesPosition: work.series_position,
      firstPublishedYear: work.first_published_year,
      author: author.name,
      authorSortName: author.sortName,
    },
    kinds,
  };
  return { evidence, locks, revision: revision(evidence) };
}
const project = (s: Awaited<ReturnType<typeof snapshot>>): AudiobookEditionIdentityMetadata => ({
  editionId: s.evidence.editionId,
  workIdentityId: s.evidence.workIdentityId,
  narrators: s.evidence.narratorRows.map((r) => r.name),
  language: s.evidence.language,
  abridged: s.evidence.abridged === null ? null : s.evidence.abridged === 1,
  locks: {
    narrators: s.locks.includes("narrators"),
    language: s.locks.includes("language"),
    abridged: s.locks.includes("abridged"),
  },
  revision: s.revision,
});
export async function getAudiobookEditionIdentityMetadata(db: Db, editionId: string) {
  if (db.isTransaction) return project(await snapshot(db, editionId));
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(async (trx) => project(await snapshot(trx, editionId)));
}

/** Catalog correction on one existing identity only; no alias adoption, history or media effects. */
export async function saveAudiobookEditionIdentityMetadata(
  db: Db,
  editionId: string,
  expectedRevision: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
) {
  const changes = parseAudiobookEditionIdentityChanges(input);
  if (!changes || typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision))
    throw new AudiobookEditionIdentityError("Invalid Edition identity changes or revision", 400);
  if (typeof authorize !== "function") throw unavailable();
  const save = async (trx: Db) => {
    // Add takes this same guard BEFORE any parent/Edition locks. Keep that order to avoid inversion.
    await lockBookIsbnWrite(trx);
    const first = await snapshot(trx, editionId);
    if (first.revision !== expectedRevision)
      throw new AudiobookEditionIdentityError(
        "Edition identity metadata changed; refresh and review."
      );
    const editionLock = await trx
      .updateTable("audiobook_editions")
      .set({ updated_at: sql.ref("updated_at") })
      .where("identity_id", "=", editionId)
      .where("work_identity_id", "=", first.evidence.workIdentityId)
      .where("manual_locks", "=", first.evidence.manualLocks)
      .where("language", first.evidence.language === null ? "is" : "=", first.evidence.language)
      .where("abridged", first.evidence.abridged === null ? "is" : "=", first.evidence.abridged)
      .executeTakeFirst();
    if (Number(editionLock.numUpdatedRows) !== 1) throw unavailable();
    const workLock = await trx
      .updateTable("works")
      .set({ title: sql.ref("title") })
      .where("identity_id", "=", first.evidence.workIdentityId)
      .where("author_identity_id", "=", first.evidence.authorId)
      .executeTakeFirst();
    if (Number(workLock.numUpdatedRows) !== 1) throw unavailable();
    await lockAudiobookImportParents(trx, editionId);
    const current = await snapshot(trx, editionId);
    if (current.revision !== first.revision) throw unavailable();
    await authorize(trx);
    if ((await snapshot(trx, editionId)).revision !== current.revision) throw unavailable();
    const prior = project(current),
      desired = { ...prior, ...changes };
    const requested = AUDIOBOOK_IDENTITY_FIELDS.filter((field) => Object.hasOwn(changes, field));
    const meaningful = requested.some(
      (field) =>
        JSON.stringify(prior[field]) !== JSON.stringify(desired[field]) || !prior.locks[field]
    );
    const locks = [
      ...current.locks,
      ...requested.filter((field) => !current.locks.includes(field)),
    ];
    const rawLocks = meaningful ? JSON.stringify(locks) : current.evidence.manualLocks;
    const repo = new AudiobookRepository(trx);
    const assertUnique = async () => {
      if (
        await repo.findDuplicateEdition(
          {
            workIdentityId: prior.workIdentityId,
            narrators: desired.narrators,
            language: desired.language,
            abridged: desired.abridged,
          },
          editionId
        )
      )
        throw collision();
    };
    const replaceNarrators =
      Object.hasOwn(changes, "narrators") &&
      JSON.stringify(prior.narrators) !== JSON.stringify(desired.narrators);
    const expected = {
      ...current.evidence,
      language: desired.language,
      abridged: desired.abridged === null ? null : desired.abridged ? 1 : 0,
      manualLocks: rawLocks,
      narratorRows: replaceNarrators
        ? desired.narrators.map((name, position) => ({
            position,
            name,
            sortName: name.toLowerCase(),
          }))
        : current.evidence.narratorRows,
    };
    if (meaningful) {
      await assertUnique();
      await assertAudiobookMetadataImportsWritable(trx, editionId, pending);
      if ((await snapshot(trx, editionId)).revision !== current.revision) throw unavailable();
      const updated = await trx
        .updateTable("audiobook_editions")
        .set({
          ...(Object.hasOwn(changes, "language") ? { language: desired.language } : {}),
          ...(Object.hasOwn(changes, "abridged") ? { abridged: expected.abridged } : {}),
          manual_locks: rawLocks,
          updated_at: nowIso(),
        })
        .where("identity_id", "=", editionId)
        .where("work_identity_id", "=", prior.workIdentityId)
        .where("manual_locks", "=", current.evidence.manualLocks)
        .where("language", prior.language === null ? "is" : "=", prior.language)
        .where(
          "abridged",
          current.evidence.abridged === null ? "is" : "=",
          current.evidence.abridged
        )
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) throw unavailable();
      if (replaceNarrators) await repo.setNarrators(editionId, desired.narrators);
    }
    await authorize(trx);
    if (meaningful) {
      await assertAudiobookMetadataImportsWritable(trx, editionId, pending);
      await assertUnique();
    }
    const saved = await snapshot(trx, editionId);
    if (saved.revision !== revision(expected)) throw unavailable();
    return project(saved);
  };
  try {
    return await (db.isTransaction ? save(db) : db.transaction().execute(save));
  } catch (error) {
    if (error instanceof BookIsbnWriteError || isAudiobookIdentityContention(error))
      throw unavailable();
    throw error;
  }
}
