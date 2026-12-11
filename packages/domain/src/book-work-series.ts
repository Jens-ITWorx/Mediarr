import { createHash } from "node:crypto";
import { isPostgresDb, lockBookIsbnWrite, nowIso, sql, type Db } from "@mediarr/database";

export const BOOK_WORK_SERIES_FIELD = "bookWorkSeries";

export class BookWorkSeriesMetadataError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 409
  ) {
    super(message);
    this.name = "BookWorkSeriesMetadataError";
  }
}

export interface BookWorkSeriesPair {
  seriesName: string | null;
  seriesPosition: number | null;
}

export interface BookWorkSeriesMetadata extends BookWorkSeriesPair {
  workIdentityId: string;
  authorIdentityId: string;
  field: {
    value: BookWorkSeriesPair;
    sourceProvider: "manual" | null;
    locked: boolean;
  };
  revision: string;
}

const unavailable = () =>
  new BookWorkSeriesMetadataError("Book Work series authority is unavailable; reload and review.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

/** A null pair is a manual clear, never permission to restore weaker file evidence. */
export function validateBookWorkSeriesPair(value: unknown): BookWorkSeriesPair {
  if (!isRecord(value) || !exactKeys(value, ["seriesName", "seriesPosition"]))
    throw new BookWorkSeriesMetadataError("Supply exactly seriesName and seriesPosition.", 400);
  const { seriesName, seriesPosition } = value;
  if (
    seriesName !== null &&
    (typeof seriesName !== "string" ||
      seriesName.length > 1000 ||
      Buffer.byteLength(seriesName, "utf8") > 4000 ||
      !seriesName.trim() ||
      /[\u0000-\u001f\u007f-\u009f]/.test(seriesName))
  )
    throw new BookWorkSeriesMetadataError(
      "Use a nonblank series name of at most 1000 characters / 4000 UTF-8 bytes without control characters, or explicitly clear it.",
      400
    );
  if (
    seriesPosition !== null &&
    (typeof seriesPosition !== "number" || !Number.isFinite(seriesPosition) || seriesPosition < 0)
  )
    throw new BookWorkSeriesMetadataError(
      "Series position must be a finite nonnegative number or null.",
      400
    );
  if (seriesName === null && seriesPosition !== null)
    throw new BookWorkSeriesMetadataError(
      "Clear the series position together with the series name.",
      400
    );
  return { seriesName, seriesPosition };
}

const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const bounded = (db: Db, column: string, limit: number) =>
  sql<
    string | null
  >`case when ${bytes(db, column)} <= ${limit} then ${sql.ref(column)} else null end`;
const timestamp = (value: unknown): value is string =>
  typeof value === "string" &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const revisionFor = (
  workId: string,
  authorId: string,
  pair: BookWorkSeriesPair,
  authority: unknown
) =>
  digest({
    version: 1,
    workIdentityId: workId,
    authorIdentityId: authorId,
    workKind: "work",
    authorKind: "author",
    ...pair,
    authority,
  });

async function snapshot(db: Db, workId: string): Promise<BookWorkSeriesMetadata> {
  const work = await db
    .selectFrom("works as w")
    .leftJoin("authors as a", "a.identity_id", "w.author_identity_id")
    .leftJoin("media_identities as wi", "wi.id", "w.identity_id")
    .leftJoin("media_identities as ai", "ai.id", "a.identity_id")
    .select([
      bounded(db, "w.identity_id", 256).as("workId"),
      bounded(db, "a.identity_id", 256).as("authorId"),
      bounded(db, "wi.kind", 32).as("workKind"),
      bounded(db, "ai.kind", 32).as("authorKind"),
      bounded(db, "w.series_name", 4000).as("seriesName"),
      "w.series_position as seriesPosition",
      sql<number>`case when ${bytes(db, "w.series_name")} <= 4000 then 1 else 0 end`.as("bounded"),
    ])
    .where("w.identity_id", "=", workId)
    .executeTakeFirst();
  if (!work) throw new BookWorkSeriesMetadataError("Book Work not found", 404);
  if (
    work.bounded !== 1 ||
    work.workId !== workId ||
    !work.authorId ||
    work.workKind !== "work" ||
    work.authorKind !== "author"
  )
    throw unavailable();
  let pair: BookWorkSeriesPair;
  try {
    pair = validateBookWorkSeriesPair({
      seriesName: work.seriesName,
      seriesPosition: work.seriesPosition,
    });
  } catch {
    throw unavailable();
  }

  // SQL bounds every authority string before hydration, including the versioned JSON value.
  const row = await db
    .selectFrom("metadata_fields")
    .select([
      bounded(db, "value", 16384).as("value"),
      bounded(db, "source_provider", 64).as("source_provider"),
      bounded(db, "source_id", 256).as("source_id"),
      bounded(db, "fetched_at", 64).as("fetched_at"),
      bounded(db, "locked_at", 64).as("locked_at"),
      "confidence",
      "locked",
      "stale",
      sql<number>`case when ${bytes(db, "value")} <= 16384
        and ${bytes(db, "source_provider")} <= 64 and ${bytes(db, "source_id")} <= 256
        and ${bytes(db, "fetched_at")} <= 64 and ${bytes(db, "locked_at")} <= 64
        then 1 else 0 end`.as("bounded"),
    ])
    .where("identity_id", "=", workId)
    .where("field", "=", BOOK_WORK_SERIES_FIELD)
    .limit(1)
    .executeTakeFirst();
  if (row) {
    if (
      row.bounded !== 1 ||
      typeof row.value !== "string" ||
      row.source_provider !== "manual" ||
      row.source_id !== null ||
      row.confidence !== 1 ||
      row.locked !== 1 ||
      ![0, 1].includes(row.stale) ||
      !timestamp(row.fetched_at) ||
      !timestamp(row.locked_at) ||
      row.fetched_at !== row.locked_at
    )
      throw unavailable();
    try {
      const value: unknown = JSON.parse(row.value);
      if (
        !isRecord(value) ||
        !exactKeys(value, ["version", "seriesName", "seriesPosition"]) ||
        value.version !== 1
      )
        throw unavailable();
      const stored = validateBookWorkSeriesPair({
        seriesName: value.seriesName,
        seriesPosition: value.seriesPosition,
      });
      if (stored.seriesName !== pair.seriesName || stored.seriesPosition !== pair.seriesPosition)
        throw unavailable();
    } catch {
      throw unavailable();
    }
  }
  const authority = row
    ? {
        identity_id: workId,
        field: BOOK_WORK_SERIES_FIELD,
        value: row.value,
        source_provider: row.source_provider,
        source_id: row.source_id,
        fetched_at: row.fetched_at,
        confidence: row.confidence,
        locked: row.locked,
        locked_at: row.locked_at,
      }
    : null;
  return {
    workIdentityId: workId,
    authorIdentityId: work.authorId,
    ...pair,
    field: { value: { ...pair }, sourceProvider: row ? "manual" : null, locked: !!row },
    revision: revisionFor(workId, work.authorId, pair, authority),
  };
}

export async function getBookWorkSeriesMetadata(
  db: Db,
  workId: string
): Promise<BookWorkSeriesMetadata> {
  if (db.isTransaction) return snapshot(db, workId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => snapshot(trx, workId));
}

async function assertNoPending(db: Db, workId: string) {
  const pending = await db
    .selectFrom("book_import_fulfillments as intent")
    .innerJoin("book_editions as edition", "edition.id", "intent.edition_id")
    .select(sql<number>`1`.as("present"))
    .where("edition.work_identity_id", "=", workId)
    .where("intent.status", "=", "pending")
    .limit(1)
    .executeTakeFirst();
  if (pending)
    throw new BookWorkSeriesMetadataError(
      "Pending Book import fulfillment requires the original Work series; finish or review it before editing."
    );
  const audioPending = await db
    .selectFrom("audiobook_import_fulfillments as intent")
    .innerJoin("audiobook_editions as edition", "edition.identity_id", "intent.edition_identity_id")
    .select(sql<number>`1`.as("present"))
    .where("edition.work_identity_id", "=", workId)
    .where("intent.status", "=", "pending")
    .limit(1)
    .executeTakeFirst();
  if (audioPending)
    throw new BookWorkSeriesMetadataError(
      "Pending Audiobook attachment requires the original Work series; finish or review it before editing."
    );
}

async function lockParents(db: Db, workId: string) {
  await lockBookIsbnWrite(db);
  const work = await db
    .updateTable("works")
    .set({ identity_id: sql.ref("identity_id") })
    .where("identity_id", "=", workId)
    .returning(bounded(db, "author_identity_id", 256).as("authorId"))
    .executeTakeFirst();
  if (work && !work.authorId) throw unavailable();
  if (work && isPostgresDb(db)) {
    await db
      .selectFrom("authors")
      .select("identity_id")
      .where("identity_id", "=", work.authorId!)
      .forUpdate()
      .execute();
    await db
      .selectFrom("media_identities")
      .select("id")
      .where("id", "in", [workId, work.authorId!])
      .orderBy("id")
      .forUpdate()
      .execute();
  }
}

/** Canonical pair and manual authority commit together; no file, job or identity effects. */
export async function saveBookWorkSeriesMetadata(
  db: Db,
  workId: string,
  expectedRevision: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
): Promise<BookWorkSeriesMetadata> {
  const pair = validateBookWorkSeriesPair(input);
  if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision))
    throw new BookWorkSeriesMetadataError("Invalid Book Work series revision", 400);
  if (typeof authorize !== "function")
    throw new BookWorkSeriesMetadataError("Current metadata authorization is unavailable.");
  const save = async (trx: Db) => {
    await lockParents(trx, workId);
    const current = await snapshot(trx, workId);
    const assertCurrent = async (revision: string) => {
      await assertNoPending(trx, workId);
      const actual = await snapshot(trx, workId);
      if (actual.revision !== revision)
        throw new BookWorkSeriesMetadataError(
          "Book Work series changed; reload and review before saving."
        );
      return actual;
    };
    await assertCurrent(expectedRevision);
    await authorize(trx);
    await assertCurrent(expectedRevision);
    const unchanged =
      current.field.locked &&
      current.seriesName === pair.seriesName &&
      current.seriesPosition === pair.seriesPosition;
    let writtenRevision = current.revision;
    if (!unchanged) {
      const now = nowIso();
      const values = {
        value: JSON.stringify({ version: 1, ...pair }),
        source_provider: "manual",
        source_id: null,
        fetched_at: now,
        confidence: 1,
        locked: 1,
        locked_at: now,
        stale: 0,
      };
      await trx
        .insertInto("metadata_fields")
        .values({ identity_id: workId, field: BOOK_WORK_SERIES_FIELD, ...values })
        .onConflict((oc) => oc.columns(["identity_id", "field"]).doUpdateSet(values))
        .execute();
      const changed = await trx
        .updateTable("works")
        .set({ series_name: pair.seriesName, series_position: pair.seriesPosition })
        .where("identity_id", "=", workId)
        .where("author_identity_id", "=", current.authorIdentityId)
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) !== 1) throw unavailable();
      // Do not adopt a trigger's coherent replacement as the proof we intended to write.
      writtenRevision = revisionFor(workId, current.authorIdentityId, pair, {
        identity_id: workId,
        field: BOOK_WORK_SERIES_FIELD,
        value: values.value,
        source_provider: values.source_provider,
        source_id: values.source_id,
        fetched_at: values.fetched_at,
        confidence: values.confidence,
        locked: values.locked,
        locked_at: values.locked_at,
      });
    }
    const saved = await assertCurrent(writtenRevision);
    if (
      saved.authorIdentityId !== current.authorIdentityId ||
      saved.seriesName !== pair.seriesName ||
      saved.seriesPosition !== pair.seriesPosition ||
      !saved.field.locked
    )
      throw unavailable();
    await authorize(trx);
    return assertCurrent(saved.revision);
  };
  return db.isTransaction ? save(db) : db.transaction().execute(save);
}
