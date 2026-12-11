import { canonicalBookIsbn } from "@mediarr/contracts";
import { isPostgresDb, lockBookIsbnWrite, sql, type Db } from "@mediarr/database";

export type BookIsbnOwner = Readonly<{ kind: "book-edition" | "audiobook-edition"; id: string }>;
export type BookIsbnAdmissionRequest = Readonly<
  {
    owner: BookIsbnOwner;
    isbn: string | null;
  } & ({ operation: "create" } | { operation: "update"; expectedIsbn: string | null })
>;
export class BookIsbnAdmissionError extends Error {
  constructor(
    message = "ISBN ownership requires review.",
    readonly statusCode: 400 | 409 = 409
  ) {
    super(message);
    this.name = "BookIsbnAdmissionError";
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pageSize = 128;
const maxIsbnBytes = 256;
const review = () => new BookIsbnAdmissionError();

function inputKey(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || Buffer.byteLength(value) > maxIsbnBytes)
    throw new BookIsbnAdmissionError("Use a valid ISBN or explicitly clear it.", 400);
  const key = canonicalBookIsbn(value);
  if (!key) throw new BookIsbnAdmissionError("Use a valid ISBN or explicitly clear it.", 400);
  return key;
}

function bounded(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const length = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${length} <= ${max} then ${ref} else null end`;
}

// Each page is bounded in both row count and projected text bytes. Oversized cursors or
// ISBNs fail closed: dropping either would make an apparently complete scan incomplete.
function ownerRows(db: Db, kind: BookIsbnOwner["kind"]) {
  // Identical source projections keep the shared Kysely joins callable without casts.
  const edition =
    kind === "book-edition"
      ? db
          .selectFrom("book_editions")
          .select(["id", "isbn", "work_identity_id", bounded(db, "kind", 32).as("kind")])
          .as("edition")
      : db
          .selectFrom("audiobook_editions")
          .select([
            "identity_id as id",
            "isbn",
            "work_identity_id",
            sql<string | null>`'audiobook-edition'`.as("kind"),
          ])
          .as("edition");
  return db
    .selectFrom(edition)
    .leftJoin("works as work", "work.identity_id", "edition.work_identity_id")
    .leftJoin("authors as author", "author.identity_id", "work.author_identity_id")
    .leftJoin("media_identities as wi", "wi.id", "work.identity_id")
    .leftJoin("media_identities as ai", "ai.id", "author.identity_id")
    .leftJoin("media_identities as ei", "ei.id", "edition.id")
    .select([
      bounded(db, "edition.id", 36).as("id"),
      bounded(db, "edition.isbn", maxIsbnBytes).as("isbn"),
      sql<number>`case when edition.isbn is null then 0 else 1 end`.as("hasIsbn"),
      bounded(db, "edition.kind", 32).as("editionKind"),
      bounded(db, "edition.work_identity_id", 36).as("workId"),
      bounded(db, "work.author_identity_id", 36).as("authorId"),
      bounded(db, "wi.kind", 32).as("workKind"),
      bounded(db, "ai.kind", 32).as("authorKind"),
      bounded(db, "ei.kind", 32).as("identityKind"),
    ]);
}
type OwnerRow = NonNullable<Awaited<ReturnType<ReturnType<typeof ownerRows>["executeTakeFirst"]>>>;

function validateRow(row: OwnerRow, kind: BookIsbnOwner["kind"]) {
  if (
    !row.id ||
    !uuid.test(row.id) ||
    !row.workId ||
    !uuid.test(row.workId) ||
    !row.authorId ||
    !uuid.test(row.authorId) ||
    row.workKind !== "work" ||
    row.authorKind !== "author" ||
    (kind === "book-edition"
      ? !["ebook", "audiobook", "print-ref"].includes(row.editionKind ?? "")
      : row.identityKind !== "audiobook-edition")
  )
    throw review();
  if (row.hasIsbn && (row.isbn === null || canonicalBookIsbn(row.isbn) === null)) throw review();
}

async function selectedRow(db: Db, owner: BookIsbnOwner) {
  return ownerRows(db, owner.kind)
    .where("edition.id", "=", owner.id)
    .executeTakeFirst();
}

async function assertAvailable(db: Db, keys: readonly (string | null)[], exempt?: BookIsbnOwner) {
  const wanted = new Set(keys.filter((key): key is string => key !== null));
  if (!wanted.size) return;
  for (const kind of ["book-edition", "audiobook-edition"] as const) {
    let cursor: string | undefined;
    for (;;) {
      let query = ownerRows(db, kind).orderBy("edition.id").limit(pageSize);
      if (cursor !== undefined) query = query.where("edition.id", ">", cursor);
      const rows = await query.execute();
      for (const row of rows) {
        if (row.id === null || (row.hasIsbn && row.isbn === null)) throw review();
        const key = canonicalBookIsbn(row.isbn);
        if (key !== null && wanted.has(key)) {
          validateRow(row, kind);
          if (exempt?.kind !== kind || exempt.id !== row.id) throw review();
        }
      }
      if (rows.length < pageSize) break;
      const next = rows.at(-1)!.id;
      if (next === null || next === cursor) throw review();
      cursor = next;
    }
  }
}

/** Availability is only a point-in-time SQL preflight, not a reservation or identity lookup.
 * End the caller's transaction before codec/filesystem effects and re-admit the final SQL write. */
export async function checkBookIsbnAvailability(
  db: Db,
  isbn: string | null
): Promise<string | null> {
  const key = inputKey(isbn);
  await lockBookIsbnWrite(db);
  await assertAvailable(db, [key]);
  return key;
}

/** SQL-only callback; its outer transaction owns authorization and all provisional writes.
 * Admission is effective only when every material ISBN writer participates. Aliases are evidence. */
export async function withBookIsbnAdmission<T>(
  db: Db,
  request: BookIsbnAdmissionRequest,
  work: (transaction: Db, canonicalIsbn: string | null) => Promise<T>
): Promise<T> {
  const owner = { ...request.owner };
  const operation = request.operation;
  const expectedIsbn = operation === "update" ? request.expectedIsbn : undefined;
  const key = inputKey(request.isbn);
  if (
    !["book-edition", "audiobook-edition"].includes(owner.kind) ||
    !uuid.test(owner.id) ||
    !["create", "update"].includes(operation) ||
    typeof work !== "function"
  )
    throw new BookIsbnAdmissionError("Invalid ISBN admission request.", 400);
  await lockBookIsbnWrite(db);
  const before = await selectedRow(db, owner);
  if (operation === "create" ? before !== undefined : before === undefined) throw review();
  if (before) {
    validateRow(before, owner.kind);
    if (before.isbn !== expectedIsbn) throw review();
  }
  const oldKey = before ? canonicalBookIsbn(before.isbn) : null;
  await assertAvailable(db, [oldKey, key], owner);
  const result = await work(db, key);
  const after = await selectedRow(db, owner);
  if (!after) throw review();
  validateRow(after, owner.kind);
  if (canonicalBookIsbn(after.isbn) !== key) throw review();
  if (
    before &&
    (["workId", "authorId", "editionKind", "workKind", "authorKind", "identityKind"] as const).some(
      (field) => before[field] !== after[field]
    )
  )
    throw review();
  await assertAvailable(db, [oldKey, key], owner);
  return result;
}
