import { createHash } from "node:crypto";
import { canonicalBookIsbn } from "@mediarr/contracts";
import {
  BookIsbnWriteError,
  isPostgresDb,
  lockBookIsbnWrite,
  nowIso,
  sql,
  type Db,
} from "@mediarr/database";
import { BookIsbnAdmissionError, withBookIsbnAdmission } from "./book-isbn-admission.js";

export class BookEditionMetadataError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 409
  ) {
    super(message);
    this.name = "BookEditionMetadataError";
  }
}

export function validateBookEditionName(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value.length > 300 ||
    !value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/.test(value)
  )
    throw new BookEditionMetadataError(
      "Choose a nonblank Edition name of at most 300 characters without control characters, or explicitly clear it.",
      400
    );
  return value.trim();
}

const unavailable = () =>
  new BookEditionMetadataError(
    "Edition metadata or its parent identity is unavailable; reload and review."
  );

export function validateBookEditionLanguage(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value.length > 35 ||
    /[\u0000-\u001f\u007f-\u009f]/.test(value) ||
    !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$/.test(value.trim())
  )
    throw new BookEditionMetadataError(
      "Use a two- or three-letter language code with optional hyphen-separated qualifiers (for example en, eng or nl-BE), or explicitly clear it.",
      400
    );
  return value.trim();
}

export function validateBookEditionIsbn(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    Buffer.byteLength(value) > 256 ||
    canonicalBookIsbn(value) === null
  )
    throw new BookEditionMetadataError(
      "Use a checksum-valid ISBN of at most 256 bytes, or explicitly clear it.",
      400
    );
  return value;
}

type EditionField = "editionName" | "language" | "isbn";
const columnFor = (field: EditionField) => (field === "editionName" ? "edition_name" : field);
const validateFor = (field: EditionField, value: unknown) =>
  field === "editionName"
    ? validateBookEditionName(value)
    : field === "language"
      ? validateBookEditionLanguage(value)
      : validateBookEditionIsbn(value);

async function fieldSnapshot(db: Db, workId: string, editionId: string, field: EditionField) {
  const edition = await db
    .selectFrom("book_editions")
    .selectAll()
    .where("id", "=", editionId)
    .executeTakeFirst();
  if (!edition) throw new BookEditionMetadataError("Edition not found", 404);
  if (edition.work_identity_id !== workId || edition.kind !== "ebook") throw unavailable();
  const parent = await db
    .selectFrom("works as work")
    .leftJoin("authors as author", "author.identity_id", "work.author_identity_id")
    .leftJoin("media_identities as wi", "wi.id", "work.identity_id")
    .leftJoin("media_identities as ai", "ai.id", "author.identity_id")
    .select(["work.author_identity_id as authorId", "wi.kind as workKind", "ai.kind as authorKind"])
    .where("work.identity_id", "=", workId)
    .executeTakeFirst();
  if (parent?.workKind !== "work" || parent.authorKind !== "author") throw unavailable();
  try {
    if (validateFor(field, edition[columnFor(field)]) !== edition[columnFor(field)])
      throw unavailable();
  } catch {
    throw unavailable();
  }
  const allEvidence = await db
    .selectFrom("book_edition_metadata_fields")
    .selectAll()
    .where("edition_id", "=", editionId)
    .orderBy("field")
    .execute();
  const isTimestamp = (s: string) =>
    typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
  for (const row of allEvidence) {
    if (row.field !== "editionName" && row.field !== "language" && row.field !== "isbn")
      throw unavailable();
    // ISBN evidence is deliberately outside the unchanged descriptive-field CAS recipes.
    // Legacy ISBN defects must not disable unrelated name/language edits.
    if (row.field === "isbn" && field !== "isbn") continue;
    let value: unknown;
    try {
      value = JSON.parse(row.value_json);
      if (validateFor(row.field, value) !== value) throw unavailable();
    } catch {
      throw unavailable();
    }
    if (
      row.source_provider !== "manual" ||
      row.locked !== 1 ||
      !isTimestamp(row.locked_at) ||
      !isTimestamp(row.updated_at) ||
      value !== edition[columnFor(row.field)]
    )
      throw unavailable();
  }
  // Each field retains its own CAS witness. A valid edit of the other field
  // does not invalidate an already reviewed change or alter the name API recipe.
  const evidence = allEvidence.filter((row) => row.field === field);
  const row = evidence[0];
  const value = edition[columnFor(field)];
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        editionId,
        workId,
        kind: edition.kind,
        authorId: parent.authorId,
        [field]: value,
        evidence,
      })
    )
    .digest("hex");
  return {
    workIdentityId: workId,
    editionId,
    kind: "ebook" as const,
    value,
    field: {
      value,
      sourceProvider: row ? ("manual" as const) : null,
      locked: !!row,
    },
    revision,
  };
}

async function snapshot(db: Db, workId: string, editionId: string) {
  const { value, ...rest } = await fieldSnapshot(db, workId, editionId, "editionName");
  return { ...rest, editionName: value };
}

async function languageSnapshot(db: Db, workId: string, editionId: string) {
  const { value, ...rest } = await fieldSnapshot(db, workId, editionId, "language");
  return { ...rest, language: value };
}

async function isbnSnapshot(db: Db, workId: string, editionId: string) {
  const { value, ...rest } = await fieldSnapshot(db, workId, editionId, "isbn");
  return { ...rest, isbn: value };
}

export async function getBookEditionIsbnMetadata(db: Db, workId: string, editionId: string) {
  if (db.isTransaction) return isbnSnapshot(db, workId, editionId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => isbnSnapshot(trx, workId, editionId));
}

const isbnReview = () =>
  new BookEditionMetadataError(
    "ISBN edits require an unused Edition with no pin, mapped asset, acquisition history or unresolved acquisition/import job. Review existing work before changing it."
  );
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function boundedJobText(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const length = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${length} <= ${max} then ${ref} else null end`;
}

async function assertUnusedIsbnEdition(db: Db, workId: string, editionId: string) {
  const refs = [`book-edition:${editionId}`, `book-work:${workId}`];
  if (
    (await db
      .selectFrom("edition_format_assets")
      .select("edition_id")
      .where("edition_id", "=", editionId)
      .executeTakeFirst()) ||
    (await db
      .selectFrom("book_format_targets")
      .select("id")
      .where("edition_id", "=", editionId)
      .executeTakeFirst()) ||
    (await db
      .selectFrom("book_import_fulfillments")
      .select("plan_id")
      .where("edition_id", "=", editionId)
      .where("status", "=", "pending")
      .limit(1)
      .executeTakeFirst()) ||
    (await db
      .selectFrom("grabs")
      .select("id")
      .where("resource_ref", "in", refs)
      .executeTakeFirst()) ||
    (await db
      .selectFrom("acquisition_delays")
      .select("id")
      .where("resource_ref", "in", refs)
      .executeTakeFirst())
  )
    throw isbnReview();

  const resource = async (input: unknown): Promise<string> => {
    if (typeof input !== "string" || input.length > 256) throw isbnReview();
    const parts = /^([a-z][a-z0-9-]*):([^\s:]+)$/.exec(input);
    if (!parts) throw isbnReview();
    if (parts[1] === "book-edition" || parts[1] === "book-work") {
      if (!uuid.test(parts[2]!)) throw isbnReview();
    } else if (parts[1]!.startsWith("book-")) {
      throw isbnReview();
    }
    if (parts[1] === "grab") return fromGrab(parts[2]);
    return input;
  };
  const fromGrab = async (id: unknown): Promise<string> => {
    if (typeof id !== "string" || !uuid.test(id)) throw isbnReview();
    const row = await db
      .selectFrom("grabs")
      .select(boundedJobText(db, "resource_ref", 256).as("resourceRef"))
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row?.resourceRef || row.resourceRef.startsWith("grab:")) throw isbnReview();
    return resource(row.resourceRef);
  };

  // These are the existing Book-capable execution paths. Workbench imports are unpinned:
  // they do not consume this Edition's ISBN. Unknown acquire/import namespaces refuse.
  let cursor: string | undefined;
  for (;;) {
    let query = db
      .selectFrom("jobs")
      .select([
        boundedJobText(db, "id", 200).as("id"),
        boundedJobText(db, "type", 128).as("type"),
        boundedJobText(db, "resource_ref", 256).as("resourceRef"),
        sql<number>`case when resource_ref is null then 0 else 1 end`.as("hasResource"),
        boundedJobText(db, "payload", 16384).as("payload"),
      ])
      .where("status", "!=", "succeeded")
      .orderBy("id")
      .limit(128);
    if (cursor !== undefined) query = query.where("id", ">", cursor);
    const rows = await query.execute();
    for (const row of rows) {
      if (!row.id || !row.type) throw isbnReview();
      // The registered enrichment handler refreshes abstract Work metadata, not Edition ISBNs.
      if (row.type === "books.enrich") continue;
      if (row.resourceRef && refs.includes(row.resourceRef)) throw isbnReview();
      const known = ["books.acquire", "acquire.search", "import.grab"].includes(row.type);
      const candidate =
        known ||
        /^(?:acquire\.|import\.)/.test(row.type) ||
        /(?:^|[._-])books?(?:$|[._-])/.test(row.type);
      if (!candidate) continue;
      if (!known || !row.payload || (row.hasResource && row.resourceRef === null))
        throw isbnReview();
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        throw isbnReview();
      }
      if (typeof payload !== "object" || payload === null || Array.isArray(payload))
        throw isbnReview();
      const record = payload as Record<string, unknown>;
      const scopes: string[] = [];
      if (row.resourceRef) scopes.push(await resource(row.resourceRef));
      if (Object.hasOwn(record, "resourceRef")) scopes.push(await resource(record.resourceRef));
      if (Object.hasOwn(record, "grabId")) scopes.push(await fromGrab(record.grabId));
      if (
        (row.type === "import.grab" && !Object.hasOwn(record, "grabId")) ||
        (row.type !== "import.grab" && !Object.hasOwn(record, "resourceRef")) ||
        !scopes.length ||
        scopes.some((scope) => scope !== scopes[0]) ||
        (row.type === "books.acquire" && !scopes[0]!.startsWith("book-")) ||
        scopes.some((scope) => refs.includes(scope))
      )
        throw isbnReview();
    }
    if (rows.length < 128) break;
    const next = rows.at(-1)!.id;
    if (!next || next === cursor) throw isbnReview();
    cursor = next;
  }
}

/** Unexposed ISBN editor prerequisite; no identity adoption, file effect or job registration. */
export async function saveBookEditionIsbnMetadata(
  db: Db,
  workId: string,
  editionId: string,
  expectedRevision: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
) {
  if (typeof authorize !== "function")
    throw new BookEditionMetadataError("Current metadata authorization is unavailable.");
  const value = validateBookEditionIsbn(input);
  if (!/^[a-f0-9]{64}$/.test(expectedRevision))
    throw new BookEditionMetadataError("Invalid metadata revision", 400);
  const save = async (trx: Db) => {
    await lockBookIsbnWrite(trx);
    await trx
      .updateTable("book_editions")
      .set({ id: editionId })
      .where("id", "=", editionId)
      .where("work_identity_id", "=", workId)
      .where("kind", "=", "ebook")
      .execute();
    if (isPostgresDb(trx)) {
      const work = await trx
        .selectFrom("works")
        .select("author_identity_id")
        .where("identity_id", "=", workId)
        .forUpdate()
        .executeTakeFirst();
      if (work) {
        await trx
          .selectFrom("authors")
          .select("identity_id")
          .where("identity_id", "=", work.author_identity_id)
          .forUpdate()
          .executeTakeFirst();
        await trx
          .selectFrom("media_identities")
          .select("id")
          .where("id", "in", [workId, work.author_identity_id])
          .orderBy("id")
          .forUpdate()
          .execute();
      }
    }
    const current = await fieldSnapshot(trx, workId, editionId, "isbn");
    if (current.revision !== expectedRevision)
      throw new BookEditionMetadataError(
        "Edition metadata changed; reload and review before saving."
      );
    const material = current.value !== value;
    return withBookIsbnAdmission(
      trx,
      {
        operation: "update",
        owner: { kind: "book-edition", id: editionId },
        isbn: value,
        expectedIsbn: current.value,
      },
      async () => {
        if (material) await assertUnusedIsbnEdition(trx, workId, editionId);
        await authorize(trx);
        if ((await fieldSnapshot(trx, workId, editionId, "isbn")).revision !== current.revision)
          throw unavailable();
        if (material) await assertUnusedIsbnEdition(trx, workId, editionId);
        if (!(
          current.value === value &&
          current.field.locked &&
          current.field.sourceProvider === "manual"
        )) {
          const now = nowIso();
          const values = {
            value_json: JSON.stringify(value),
            source_provider: "manual",
            locked: 1,
            locked_at: now,
            updated_at: now,
          };
          await trx
            .insertInto("book_edition_metadata_fields")
            .values({ edition_id: editionId, field: "isbn", ...values })
            .onConflict((oc) => oc.columns(["edition_id", "field"]).doUpdateSet(values))
            .execute();
          await trx
            .updateTable("book_editions")
            .set({ isbn: value })
            .where("id", "=", editionId)
            .where("work_identity_id", "=", workId)
            .where("kind", "=", "ebook")
            .execute();
        }
        const saved = await fieldSnapshot(trx, workId, editionId, "isbn");
        if (saved.value !== value || !saved.field.locked || saved.field.sourceProvider !== "manual")
          throw unavailable();
        await authorize(trx);
        if (material) await assertUnusedIsbnEdition(trx, workId, editionId);
        const final = await fieldSnapshot(trx, workId, editionId, "isbn");
        if (final.revision !== saved.revision) throw unavailable();
        const { value: isbn, ...rest } = final;
        return { ...rest, isbn };
      }
    );
  };
  try {
    return await (db.isTransaction ? save(db) : db.transaction().execute(save));
  } catch (error) {
    if (error instanceof BookIsbnAdmissionError)
      throw new BookEditionMetadataError(error.message, error.statusCode);
    if (error instanceof BookIsbnWriteError) throw new BookEditionMetadataError(error.message);
    throw error;
  }
}

export async function getBookEditionLanguageMetadata(db: Db, workId: string, editionId: string) {
  if (db.isTransaction) return languageSnapshot(db, workId, editionId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => languageSnapshot(trx, workId, editionId));
}

export async function getBookEditionMetadata(db: Db, workId: string, editionId: string) {
  if (db.isTransaction) return snapshot(db, workId, editionId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => snapshot(trx, workId, editionId));
}

/** Only this descriptive name and its Edition-scoped manual authority change. */
export async function saveBookEditionNameMetadata(
  db: Db,
  workId: string,
  editionId: string,
  expectedRevision: string,
  input: unknown
) {
  const saved = await saveField(db, workId, editionId, expectedRevision, input, "editionName");
  const { value, ...rest } = saved;
  return { ...rest, editionName: value };
}

/** Language is Edition-owned descriptive metadata, not an immediate acquisition or file effect. */
export async function saveBookEditionLanguageMetadata(
  db: Db,
  workId: string,
  editionId: string,
  expectedRevision: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
) {
  if (typeof authorize !== "function")
    throw new BookEditionMetadataError("Current metadata authorization is unavailable.");
  const saved = await saveField(
    db,
    workId,
    editionId,
    expectedRevision,
    input,
    "language",
    authorize
  );
  const { value, ...rest } = saved;
  return { ...rest, language: value };
}

async function saveField(
  db: Db,
  workId: string,
  editionId: string,
  expectedRevision: string,
  input: unknown,
  field: EditionField,
  authorize?: (transaction: Db) => Promise<void>
) {
  const value = validateFor(field, input);
  if (!/^[a-f0-9]{64}$/.test(expectedRevision))
    throw new BookEditionMetadataError("Invalid metadata revision", 400);
  const save = async (trx: Db) => {
    // Pin replacement can acquire an Edition FK lock while holding Work; arbitrate before either.
    await lockBookIsbnWrite(trx);
    await trx
      .updateTable("book_editions")
      .set({ id: editionId })
      .where("id", "=", editionId)
      .where("work_identity_id", "=", workId)
      .where("kind", "=", "ebook")
      .execute();
    if (isPostgresDb(trx)) {
      const work = await trx
        .selectFrom("works")
        .select("author_identity_id")
        .where("identity_id", "=", workId)
        .forUpdate()
        .executeTakeFirst();
      if (work) {
        await trx
          .selectFrom("authors")
          .select("identity_id")
          .where("identity_id", "=", work.author_identity_id)
          .forUpdate()
          .executeTakeFirst();
        await trx
          .selectFrom("media_identities")
          .select("id")
          .where("id", "in", [workId, work.author_identity_id])
          .orderBy("id")
          .forUpdate()
          .execute();
      }
    }
    const current = await fieldSnapshot(trx, workId, editionId, field);
    const currentParent = await trx
      .selectFrom("works")
      .select("author_identity_id")
      .where("identity_id", "=", workId)
      .executeTakeFirstOrThrow();
    if (current.revision !== expectedRevision)
      throw new BookEditionMetadataError(
        "Edition metadata changed; reload and review before saving."
      );
    await authorize?.(trx);
    if (
      current.value === value &&
      current.field.sourceProvider === "manual" &&
      current.field.locked
    )
      return current;
    const now = nowIso();
    const values = {
      value_json: JSON.stringify(value),
      source_provider: "manual",
      locked: 1,
      locked_at: now,
      updated_at: now,
    };
    await trx
      .insertInto("book_edition_metadata_fields")
      .values({ edition_id: editionId, field, ...values })
      .onConflict((oc) => oc.columns(["edition_id", "field"]).doUpdateSet(values))
      .execute();
    await trx
      .updateTable("book_editions")
      .set({ [columnFor(field)]: value })
      .where("id", "=", editionId)
      .where("work_identity_id", "=", workId)
      .where("kind", "=", "ebook")
      .execute();
    const saved = await fieldSnapshot(trx, workId, editionId, field);
    const savedParent = await trx
      .selectFrom("works")
      .select("author_identity_id")
      .where("identity_id", "=", workId)
      .executeTakeFirstOrThrow();
    if (savedParent.author_identity_id !== currentParent.author_identity_id) throw unavailable();
    if (saved.value !== value || !saved.field.locked || saved.field.sourceProvider !== "manual")
      throw unavailable();
    await authorize?.(trx);
    return saved;
  };
  return db.isTransaction ? save(db) : db.transaction().execute(save);
}
