import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { BOOK_AUTHOR_FORMAT_PAGE_SIZE, BOOK_AUTHOR_FORMAT_TRANSACTION_MS, authorFormatAckSchema, authorFormatReviewSchema, authorFormatSelectionSchema, type AuthorFormatCounts, type AuthorFormatReview, type AuthorFormatSelection } from "@mediarr/contracts/requests/book-author-formats";
import { BookMonitoringService, BookTargetError, type BookFormatIntentSnapshot } from "@mediarr/books";
import { isPostgresDb, lockBookIsbnWrite, lockQualityProfileReferences, nowIso, QualityProfileReferenceError, sql, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import { validateBookProfileAssignment } from "./policy.js";

const CHUNK = 100;
const conflict: (message: string) => never = (message) => { throw new AppError(ErrorCode.CONFLICT, message, 409); };
function mapAuthorFormatError(error: unknown): never {
  if (error && typeof error === "object" && "code" in error && ["57014", "55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(String(error.code))) conflict("The author-format database budget or lock limit was exceeded. No partial changes were committed.");
  if (error instanceof QualityProfileReferenceError) conflict(error.message);
  if (error instanceof BookTargetError) throw new AppError(error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT, error.message, error.statusCode);
  throw error;
}
const blankCounts = (): AuthorFormatCounts => ({ works: 0, changedWorks: 0, addedTargets: 0, updatedTargets: 0, removedTargets: 0, unchangedTargets: 0 });
const canonical = (value: BookFormatIntentSnapshot) => JSON.stringify([value.format, value.editionId]);
const stableTargets = (values: BookFormatIntentSnapshot[]) => [...values].sort((a, b) => canonical(a).localeCompare(canonical(b)) || a.id.localeCompare(b.id));
const sameIntent = (a: BookFormatIntentSnapshot, b: BookFormatIntentSnapshot) => a.requirement === b.requirement && a.monitored === b.monitored && a.qualityProfileId === b.qualityProfileId;

/** Existing multiple edition pins for a format are preserved. Only absent formats get one any-edition target. */
export function planAuthorWorkFormats(before: BookFormatIntentSnapshot[], formats: AuthorFormatSelection) {
  if (new Set(before.map(canonical)).size !== before.length) conflict("Duplicate edition/format targets need individual review before an author-wide change.");
  const chosen = new Set(formats);
  const after: AuthorFormatReview["works"][number]["after"] = before.filter(target => chosen.has(target.format)).map(target => ({ ...target, requirement: "required", monitored: true }));
  for (const format of formats) if (!before.some(target => target.format === format)) after.push({ id: null, format, editionId: null, qualityProfileId: null, requirement: "required", monitored: true });
  const counts = { addedTargets: after.filter(target => target.id === null).length,
    updatedTargets: after.filter(target => target.id !== null && !sameIntent(before.find(old => old.id === target.id)!, target as BookFormatIntentSnapshot)).length,
    removedTargets: before.filter(target => !chosen.has(target.format)).length, unchangedTargets: 0 };
  counts.unchangedTargets = before.length - counts.removedTargets - counts.updatedTargets;
  return { after, counts, changed: counts.addedTargets + counts.updatedTargets + counts.removedTargets > 0 };
}
type WorkBudget = (() => void) & { remaining: () => number };
function budget(signal?: AbortSignal, clock: () => number = () => performance.now()): WorkBudget {
  const start = clock(), remaining = () => BOOK_AUTHOR_FORMAT_TRANSACTION_MS - (clock() - start);
  return Object.assign(() => { signal?.throwIfAborted(); if (remaining() <= 0) conflict("The author-format work budget was exceeded. No partial changes were committed."); }, { remaining });
}
async function constrain(db: Db, check: WorkBudget) {
  check();
  if (isPostgresDb(db)) {
    const milliseconds = String(Math.max(1, Math.floor(check.remaining())));
    await sql`select set_config('statement_timeout', ${milliseconds}, true), set_config('lock_timeout', ${String(Math.max(1, Math.min(2000, Math.floor(check.remaining()))))}, true)`.execute(db);
  }
  check();
}
async function scanAuthor(db: Db, authorId: string, formats: AuthorFormatSelection, scope: string, check: WorkBudget, options: { after?: string; lock?: boolean } = {}) {
  check();
  let authorQuery = db.selectFrom("authors").innerJoin("media_identities", "media_identities.id", "authors.identity_id")
    .select(["authors.identity_id", "authors.name", "authors.monitored", "media_identities.kind"]).where("authors.identity_id", "=", authorId);
  // This is the actual FK target. FOR UPDATE conflicts with the FK KEY SHARE acquired by new Work inserts.
  if (options.lock && isPostgresDb(db)) authorQuery = authorQuery.forUpdate("authors");
  await constrain(db, check);
  const author = await authorQuery.executeTakeFirst(); check();
  if (!author) throw new AppError(ErrorCode.NOT_FOUND, "Author not found", 404);
  if (author.kind !== "author" || ![0, 1].includes(author.monitored)) conflict("The current author identity or monitoring is invalid.");
  const hash = createHash("sha256").update(JSON.stringify(["book-author-formats-v1", scope, authorId, author.name, author.monitored, [...formats].sort()]));
  const counts = blankCounts(), works: AuthorFormatReview["works"] = [], profiles = new Set<string>();
  let after: string | null = null, extra = false;
  while (true) {
    check();
    let query = db.selectFrom("works").innerJoin("media_identities", "media_identities.id", "works.identity_id")
      .select(["works.identity_id", "works.title", "works.monitored", "media_identities.kind"])
      .where("works.author_identity_id", "=", authorId).orderBy("works.identity_id").limit(CHUNK);
    if (after !== null) query = query.where("works.identity_id", ">", after);
    if (options.lock && isPostgresDb(db)) query = query.forUpdate("works");
    await constrain(db, check);
    const rows = await query.execute(); check(); if (rows.length === 0) break;
    await constrain(db, check);
    const targets = await db.selectFrom("book_format_targets as target").leftJoin("book_editions as edition", "edition.id", "target.edition_id")
      .selectAll("target").select("edition.work_identity_id as editionWorkId").where("target.work_identity_id", "in", rows.map(row => row.identity_id)).execute(); check();
    for (const work of rows) {
      if (work.kind !== "work" || ![0,1].includes(work.monitored)) conflict("A registered Work has invalid identity or monitoring. Review it individually.");
      const raw = targets.filter(target => target.work_identity_id === work.identity_id);
      if (raw.some(target => ![0,1].includes(target.monitored) || (target.edition_id !== null && target.editionWorkId !== work.identity_id))) conflict("A registered format has invalid monitoring or an edition outside its Work.");
      const parsed = authorFormatReviewSchema.shape.works.element.shape.before.safeParse(raw.map(target => ({ id: target.id, format: target.format, editionId: target.edition_id, qualityProfileId: target.quality_profile_id, requirement: target.requirement, monitored: target.monitored === 1 })));
      if (!parsed.success) conflict("A registered format target is invalid. Review the Work individually.");
      const before = stableTargets(parsed.data), plan = planAuthorWorkFormats(before, formats);
      hash.update("\n").update(JSON.stringify([work.identity_id, work.title, work.monitored, before]));
      counts.works++; if (plan.changed) counts.changedWorks++;
      for (const key of ["addedTargets", "updatedTargets", "removedTargets", "unchangedTargets"] as const) counts[key] += plan.counts[key];
      for (const target of plan.after) if (target.qualityProfileId) profiles.add(target.qualityProfileId);
      if (!options.after || work.identity_id > options.after) {
        if (works.length < BOOK_AUTHOR_FORMAT_PAGE_SIZE) works.push({ id: work.identity_id, title: work.title, monitored: work.monitored === 1, before, after: plan.after, changed: plan.changed }); else extra = true;
      }
    }
    after = rows.at(-1)!.identity_id;
  }
  check();
  return { author: { id: author.identity_id, name: author.name, monitored: author.monitored === 1 }, formats, revision: hash.digest("hex"), counts, works, profiles, nextAfter: extra ? works.at(-1)!.id : null };
}

export async function reviewBookAuthorFormats(db: Db, authorId: string, selection: unknown, scope: string, options: { after?: string; expectedRevision?: string; signal?: AbortSignal; assertCurrent?: () => Promise<void>; clock?: () => number } = {}) {
  const formats = authorFormatSelectionSchema.parse(selection).sort(), check = budget(options.signal, options.clock);
  check(); await options.assertCurrent?.(); check();
  const read = async (trx: Db) => {
    const plan = await scanAuthor(trx, authorId, formats, scope, check, options.after ? { after: options.after } : {});
    if (options.expectedRevision && options.expectedRevision !== plan.revision) conflict("The author's registered works or format goals changed. Review again.");
    return authorFormatReviewSchema.parse({ scope: "current-registered-author-works", author: plan.author, formats, revision: plan.revision, readAt: nowIso(), limits: { previewPageSize: BOOK_AUTHOR_FORMAT_PAGE_SIZE, transactionMs: BOOK_AUTHOR_FORMAT_TRANSACTION_MS }, counts: plan.counts, works: plan.works, nextAfter: plan.nextAfter });
  };
  try {
    const result = db.isTransaction ? await read(db) : isPostgresDb(db) ? await db.transaction().setIsolationLevel("repeatable read").execute(read) : await db.transaction().execute(read);
    check(); await options.assertCurrent?.(); check(); return result;
  } catch (error) { return mapAuthorFormatError(error); }
}

export async function applyBookAuthorFormats(db: Db, authorId: string, input: { formats: AuthorFormatSelection; expectedRevision: string }, scope: string, authorize: (trx: Db) => Promise<void>, options: { clock?: () => number } = {}) {
  const formats = authorFormatSelectionSchema.parse(input.formats).sort(), check = budget(undefined, options.clock);
  try { return await db.transaction().execute(async trx => {
    await constrain(trx, check); await lockBookIsbnWrite(trx); check();
    return withRepresentationWrite(trx, async transaction => {
      await constrain(transaction, check); await authorize(transaction); check();
      const plan = await scanAuthor(transaction, authorId, formats, scope, check, { lock: true });
      if (plan.revision !== input.expectedRevision) conflict("The author's registered works or format goals changed. No changes were committed.");
      if (plan.counts.changedWorks === 0) conflict("There are no reviewed desired-format changes to apply.");
      for (const profileId of [...plan.profiles].sort()) { await constrain(transaction, check); await lockQualityProfileReferences(transaction, [profileId]); check(); }
      let after: string | null = null;
      while (true) {
        check();
        let query = transaction.selectFrom("works").select("identity_id").where("author_identity_id", "=", authorId).orderBy("identity_id").limit(CHUNK);
        if (after !== null) query = query.where("identity_id", ">", after);
        await constrain(transaction, check);
        const rows = await query.execute(); check(); if (rows.length === 0) break;
        for (const work of rows) {
          const monitoring = new BookMonitoringService(transaction), before = await monitoring.targetsFor(work.identity_id); check();
          const wanted = planAuthorWorkFormats(before, formats);
          await constrain(transaction, check);
          await monitoring.setTargets(work.identity_id, wanted.after.map(target => ({ format: target.format, editionId: target.editionId, qualityProfileId: target.qualityProfileId, requirement: target.requirement, monitored: target.monitored })), before,
            async connection => { check(); if (connection !== transaction) throw new Error("Author-format mutation escaped its owning transaction"); }, validateBookProfileAssignment); check();
        }
        after = rows.at(-1)!.identity_id;
      }
      await constrain(transaction, check); await authorize(transaction); check();
      return authorFormatAckSchema.parse({ scope: "current-registered-author-works", authorId, reviewedRevision: plan.revision, counts: plan.counts });
    });
  }); } catch (error) {
    return mapAuthorFormatError(error);
  }
}
