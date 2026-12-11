import { applicationMessage } from "@mediarr/contracts/api-messages";
import { validateBookProfileAssignment } from "./policy.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, lockBookIsbnWrite, sql, type Db } from "@mediarr/database";
import { BookRepository, IdentityRepository } from "@mediarr/domain";
import { BookMonitoringService, type DesiredFormat } from "@mediarr/books";

const BOOK_ADD_LOCK = 984002;
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.book_or_author_identity_is_ea328a782c"),
    409
  );

/** Resolve every holder; provider aliases permit conflicts and never authorize a guessed merge. */
export async function resolveProviderBook(db: Db, olid: string) {
  const holders = await db
    .selectFrom("external_aliases")
    .leftJoin("media_identities", "media_identities.id", "external_aliases.identity_id")
    .leftJoin("works", "works.identity_id", "external_aliases.identity_id")
    .select([
      "external_aliases.identity_id as id",
      "media_identities.kind as kind",
      "works.identity_id as workId",
    ])
    .where("external_aliases.provider", "=", "openlibrary")
    .where("external_aliases.namespace", "=", "work")
    .where("external_aliases.value", "=", olid)
    .execute();
  const unresolved = await db
    .selectFrom("identity_conflicts")
    .select("id")
    .where("provider", "=", "openlibrary")
    .where("namespace", "=", "work")
    .where("value", "=", olid)
    .where("status", "=", "open")
    .executeTakeFirst();
  if (unresolved) return { identityState: "conflict" as const, workId: null };
  if (holders.length === 0) return { identityState: "new" as const, workId: null };
  const holder = holders[0];
  if (holders.length !== 1 || holder?.kind !== "work" || holder.workId !== holder.id)
    return { identityState: "conflict" as const, workId: null };
  return { identityState: "existing" as const, workId: holder.id };
}

export interface AddProviderBookInput {
  olid: string;
  title: string;
  author: string;
  firstPublishedYear?: number | null;
  formats: {
    format: DesiredFormat;
    requirement: "required" | "optional";
    qualityProfileId?: string | null;
  }[];
}

/** Creation is one database commit. Replay preserves current operator preferences verbatim. */
export async function addProviderBook(
  db: Db,
  input: AddProviderBookInput,
  authorize?: (transaction: Db) => Promise<void>
) {
  return db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    // Serialize this Add flow before any identity read. The false SQLite UPDATE
    // takes its database writer without matching rows or firing row triggers.
    // Generic alias writers keep their conflict semantics; this is not global uniqueness.
    if (isPostgresDb(trx)) await sql`select pg_advisory_xact_lock(${BOOK_ADD_LOCK})`.execute(trx);
    else await sql`update media_identities set id = id where 0 = 1`.execute(trx);
    await authorize?.(trx);
    const existing = await resolveProviderBook(trx, input.olid);
    if (existing.identityState === "conflict") throw conflict();
    if (existing.identityState === "existing") return { workId: existing.workId!, existed: true };

    const normalizedAuthor = input.author.trim().toLowerCase();
    const authors = await trx
      .selectFrom("authors")
      .leftJoin("media_identities", "media_identities.id", "authors.identity_id")
      .select(["authors.identity_id as id", "media_identities.kind as kind"])
      .where((eb) =>
        eb.or([
          eb(sql<string>`lower(trim(authors.name))`, "=", normalizedAuthor),
          eb(sql<string>`lower(trim(authors.sort_name))`, "=", normalizedAuthor),
        ])
      )
      .execute();
    // Canonical names remain reusable after a sort-name-only edit. Both fields
    // are a name heuristic: multiple holders require review, never a preference.
    const holders = [...new Map(authors.map((author) => [author.id, author])).values()];
    if (holders.length > 1 || (holders.length === 1 && holders[0]?.kind !== "author"))
      throw conflict();
    const books = new BookRepository(trx);
    const authorId =
      holders[0]?.id ??
      (await books.createAuthor({ name: input.author.trim(), sortName: normalizedAuthor }));
    const workId = await books.addWork(authorId, {
      title: input.title.trim(),
      ...(input.firstPublishedYear != null ? { firstPublishedYear: input.firstPublishedYear } : {}),
    });
    const alias = await new IdentityRepository(trx).setExternalAlias(workId, {
      provider: "openlibrary",
      namespace: "work",
      value: input.olid,
      confidence: 1,
    });
    if (alias.conflictId !== null) throw conflict();
    const resolved = await resolveProviderBook(trx, input.olid);
    if (resolved.identityState !== "existing" || resolved.workId !== workId) throw conflict();
    await new BookMonitoringService(trx).setTargets(
      workId,
      input.formats.map((target) => ({ ...target, editionId: null, monitored: true })),
      undefined,
      undefined,
      validateBookProfileAssignment
    );
    await authorize?.(trx);
    return { workId, existed: false };
  });
}
