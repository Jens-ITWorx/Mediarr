import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import type { Runtime } from "../services/runtime.js";

/**
 * OM036 + OM038: one author's works with ownership per format (e-book and audiobook), including
 * the works published under linked pseudonyms. Reads only recorded library state; it never infers
 * works the library does not hold. Linking a pseudonym stores one row and changes nothing else.
 */
export type FormatOwnership = "present" | "wanted" | "none";

const authorParams = z.object({ id: z.string().min(1).max(128) });
const pseudonymParams = z.object({ id: z.string().min(1).max(128), pseudonymId: z.string().min(1).max(128) });
const linkBody = z.object({ pseudonymId: z.string().min(1).max(128) }).strict();

/** E-book ownership from the work's format targets: any fulfilled → present, any followed wanted → wanted. */
export function ebookOwnership(targets: readonly { state: string; monitored: number | boolean }[]): FormatOwnership {
  if (targets.some((t) => t.state === "fulfilled")) return "present";
  if (targets.some((t) => t.state === "wanted" && Number(t.monitored) === 1)) return "wanted";
  return "none";
}

/** Audiobook ownership: an edition with a representation → present, a followed edition → wanted. */
export function audiobookOwnership(
  editions: readonly { monitored: number; hasRepresentation: boolean }[]
): FormatOwnership {
  if (editions.some((e) => e.hasRepresentation)) return "present";
  if (editions.some((e) => Number(e.monitored) === 1)) return "wanted";
  return "none";
}

const notFound = () => new AppError(ErrorCode.NOT_FOUND, "Author not found", 404);

export function registerBookAuthorOverviewRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/books/authors/:id/overview", { schema: { params: authorParams, tags: ["books"] } }, async (req) => {
    const { id } = authorParams.parse(req.params);
    const author = await db.selectFrom("authors").selectAll().where("identity_id", "=", id).executeTakeFirst();
    if (!author) throw notFound();
    // A pseudonym's overview is its primary author's overview.
    const primaryLink = await db
      .selectFrom("book_author_pseudonyms")
      .select("author_identity_id")
      .where("pseudonym_identity_id", "=", id)
      .executeTakeFirst();
    const primaryId = primaryLink?.author_identity_id ?? id;
    const primary =
      primaryId === id
        ? author
        : await db.selectFrom("authors").selectAll().where("identity_id", "=", primaryId).executeTakeFirst();
    if (!primary) throw notFound();
    const pseudonymRows = await db
      .selectFrom("book_author_pseudonyms")
      .innerJoin("authors", "authors.identity_id", "book_author_pseudonyms.pseudonym_identity_id")
      .select(["authors.identity_id as identityId", "authors.name as name", "authors.monitored as monitored"])
      .where("book_author_pseudonyms.author_identity_id", "=", primaryId)
      .orderBy("authors.sort_name")
      .execute();
    const authorIds = [primaryId, ...pseudonymRows.map((row) => row.identityId)];
    const names = new Map<string, string>([[primaryId, primary.name], ...pseudonymRows.map((r) => [r.identityId, r.name] as [string, string])]);
    const monitoredAuthors = new Map<string, boolean>([
      [primaryId, Number(primary.monitored) === 1],
      ...pseudonymRows.map((r) => [r.identityId, Number(r.monitored) === 1] as [string, boolean]),
    ]);
    const works = await db
      .selectFrom("works")
      .selectAll()
      .where("author_identity_id", "in", authorIds)
      .orderBy("first_published_year")
      .orderBy("title")
      .limit(2_000)
      .execute();
    const workIds = works.map((w) => w.identity_id);
    const [targets, editions] = workIds.length
      ? await Promise.all([
          db.selectFrom("book_format_targets").selectAll().where("work_identity_id", "in", workIds).execute(),
          db
            .selectFrom("audiobook_editions")
            .leftJoin("audiobook_representations", "audiobook_representations.edition_identity_id", "audiobook_editions.identity_id")
            .select([
              "audiobook_editions.identity_id as editionId",
              "audiobook_editions.work_identity_id as workId",
              "audiobook_editions.monitored as monitored",
              "audiobook_representations.id as representationId",
            ])
            .where("audiobook_editions.work_identity_id", "in", workIds)
            .execute(),
        ])
      : [[], []];
    const authorsList = await db
      .selectFrom("authors")
      .select(["identity_id", "name"])
      .where("identity_id", "not in", authorIds)
      .orderBy("sort_name")
      .limit(2_000)
      .execute();
    return {
      author: { identityId: primary.identity_id, name: primary.name, monitored: Number(primary.monitored) === 1 },
      requestedAuthorId: id,
      pseudonyms: pseudonymRows.map((row) => ({ identityId: row.identityId, name: row.name })),
      // Candidates for a new pseudonym link: authors that are neither this author nor linked already.
      linkCandidates: authorsList.map((row) => ({ identityId: row.identity_id, name: row.name })),
      works: works.map((work) => {
        const workTargets = targets.filter((t) => t.work_identity_id === work.identity_id);
        const workEditions = new Map<string, { monitored: number; hasRepresentation: boolean }>();
        for (const row of editions.filter((e) => e.workId === work.identity_id)) {
          const current = workEditions.get(row.editionId) ?? { monitored: row.monitored, hasRepresentation: false };
          if (row.representationId) current.hasRepresentation = true;
          workEditions.set(row.editionId, current);
        }
        const firstEdition = editions.find((e) => e.workId === work.identity_id);
        return {
          identityId: work.identity_id,
          title: work.title,
          year: work.first_published_year,
          seriesName: work.series_name,
          seriesPosition: work.series_position,
          monitored: Number(work.monitored) === 1,
          publishedAs: work.author_identity_id === primaryId ? null : (names.get(work.author_identity_id) ?? null),
          publishedAsId: work.author_identity_id,
          publishedAsMonitored: monitoredAuthors.get(work.author_identity_id) ?? false,
          ebook: ebookOwnership(workTargets),
          audiobook: audiobookOwnership([...workEditions.values()]),
          audiobookEditionId: firstEdition?.editionId ?? null,
          formats: workTargets.map((t) => ({
            id: t.id,
            format: t.format,
            requirement: t.requirement,
            state: t.state,
            monitored: Number(t.monitored) === 1,
            editionId: t.edition_id,
            qualityProfileId: t.quality_profile_id,
          })),
        };
      }),
    };
  });

  app.post("/books/authors/:id/pseudonyms", { schema: { params: authorParams, body: linkBody, tags: ["books"] } }, async (req) => {
    requireAdmin(req);
    const { id } = authorParams.parse(req.params);
    const { pseudonymId } = linkBody.parse(req.body);
    if (pseudonymId === id) throw new AppError(ErrorCode.CONFLICT, "An author cannot be its own pseudonym", 409);
    const authority = currentAdminDatabaseWrite(req, runtime, "books.author.pseudonym.link");
    await db.transaction().execute(async (trx) => {
      await authority(trx);
      const found = await trx.selectFrom("authors").select("identity_id").where("identity_id", "in", [id, pseudonymId]).execute();
      if (found.length !== 2) throw notFound();
      // No chains: the primary must not itself be a pseudonym, and the pseudonym must not have its own.
      const conflicting = await trx
        .selectFrom("book_author_pseudonyms")
        .select(["author_identity_id", "pseudonym_identity_id"])
        .where((eb) =>
          eb.or([
            eb("pseudonym_identity_id", "=", id),
            eb("pseudonym_identity_id", "=", pseudonymId),
            eb("author_identity_id", "=", pseudonymId),
          ])
        )
        .execute();
      if (conflicting.length > 0)
        throw new AppError(ErrorCode.CONFLICT, "One of these authors is already part of another pseudonym link", 409);
      await trx
        .insertInto("book_author_pseudonyms")
        .values({ author_identity_id: id, pseudonym_identity_id: pseudonymId, created_by: req.sessionUser?.id ?? null, created_at: nowIso() })
        .execute();
    });
    return { ok: true, authorId: id, pseudonymId };
  });

  app.delete(
    "/books/authors/:id/pseudonyms/:pseudonymId",
    { schema: { params: pseudonymParams, tags: ["books"] } },
    async (req) => {
      requireAdmin(req);
      const { id, pseudonymId } = pseudonymParams.parse(req.params);
      const authority = currentAdminDatabaseWrite(req, runtime, "books.author.pseudonym.unlink");
      const removed = await db.transaction().execute(async (trx) => {
        await authority(trx);
        const result = await trx
          .deleteFrom("book_author_pseudonyms")
          .where("author_identity_id", "=", id)
          .where("pseudonym_identity_id", "=", pseudonymId)
          .executeTakeFirst();
        return Number(result.numDeletedRows);
      });
      if (removed === 0) throw notFound();
      return { ok: true };
    }
  );
}
