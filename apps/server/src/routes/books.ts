import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { projectBookDocumentFacts, publicBookMediaInfo } from "../services/bookFileFacts.js";
import { projectBookEditionFacts } from "../services/bookEditionFacts.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { registerBookAuthorFormatRoutes } from "./bookAuthorFormats.js";
import { registerBookAuthorOverviewRoutes } from "./bookAuthorOverview.js";
import {
  assertBookTarget,
  BookMonitoringService,
  bookResourceRef,
  BookTargetError,
  SUPPORTED_FORMATS,
  type BookFormatIntentSnapshot,
  type DesiredFormat,
} from "@mediarr/books";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { formatSchema } from "@mediarr/contracts/requests/books";
import {
  putBooksWorksByWorkIdEditionsByEditionIdMetadataBodySchema,
  postBooksWorksByIdSeriesFollowBodySchema,
  putBooksWorksByIdMonitoringBodySchema,
  requestSchema_3e842f2ec7,
  getBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationOperationsQuerySchema,
  requestSchema_508b9c0dfd,
  postBooksBodySchema,
  postBooksWorksByIdSearchBodySchema,
  putBooksAuthorsByIdMonitoringBodySchema,
  putBooksWorksByIdFormatsBodySchema,
  postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelBodySchema,
  putBooksWorksByIdEditionsByEditionIdMonitoringParamsSchema,
  putBooksWorksByIdEditionsByEditionIdMonitoringBodySchema,
  putBooksWorksByIdFormatsByFormatEditionParamsSchema,
  requestSchema_c0fd81cd4d,
  postBooksWorksByWorkIdEditionsByEditionIdImportFulfillmentsByPlanIdRecoverBodySchema,
  getBooksWorksByIdParamsSchema,
  putBooksWorksByWorkIdSeriesMetadataBodySchema,
  putBooksWorksByIdFormatsByFormatEditionBodySchema,
  requestSchema_ec29ef3386,
  getBooksSearchQuerySchema,
  putBooksAuthorsByIdMonitoringParamsSchema,
  requestSchema_f4e26f8c89,
  postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelParamsSchema,
} from "@mediarr/contracts/requests/books";
import { BookIsbnWriteError, lockBookIsbnWrite, type Db } from "@mediarr/database";
import {
  AuthorMetadataError,
  BookEditionMetadataError,
  BookRepository,
  bookWorkMonitoring,
  BookWorkSeriesMetadataError,
  getAuthorMetadata,
  getBookEditionIsbnMetadata,
  getBookEditionLanguageMetadata,
  getBookEditionMetadata,
  getBookWorkSeriesMetadata,
  saveAuthorMetadata,
  saveBookEditionIsbnMetadata,
  saveBookEditionLanguageMetadata,
  saveBookEditionNameMetadata,
  saveBookWorkSeriesMetadata,
  validateBookEditionIsbn,
  validateBookEditionLanguage,
} from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import { addProviderBook, resolveProviderBook } from "../services/bookAdd.js";
import { createBookCatalogueSearch } from "../services/bookCatalogueSearch.js";
import { bookAuthorMonitoring, setBookAuthorMonitoring } from "../services/bookAuthorMonitoring.js";
import {
  setBookEditionMonitoring,
  type BookEditionMonitoringInput,
} from "../services/bookEditionMonitoring.js";
import {
  enqueueBookImportRecovery,
  listBookImportRecoveries,
  mapBookRecoveryError,
} from "../services/bookImportRecovery.js";
import {
  cancelBookOrganization,
  enqueueBookOrganization,
  enqueueBookOrganizationRecovery,
  listBookOrganizations,
  mapBookOrganizationError,
  reviewBookOrganization,
} from "../services/bookOrganization.js";
import {
  setBookWorkMonitoring,
  type BookWorkMonitoringInput,
} from "../services/bookWorkMonitoring.js";
import { libraryDiskSizes } from "../services/library-disk-size.js";
import { listBookUpcoming } from "../services/bookUpcoming.js";
import {
  bookMetadataConflictBody,
  resolveBookMetadataConflicts,
  type BookMetadataConflictBody,
} from "../services/bookMetadataConflicts.js";
import { validateBookProfileAssignment } from "../services/policy.js";
import type { Runtime } from "../services/runtime.js";
import { SESSION_COOKIE, validateSession } from "../services/sessions.js";
import { artworkPresence, searchArtworkUrl } from "./artwork.js";

export function registerBookRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  registerBookAuthorFormatRoutes(app, db, runtime);
  registerBookAuthorOverviewRoutes(app, db, runtime);
  const repo = new BookRepository(db);
  const editionMetadataParams = requestSchema_c0fd81cd4d;
  const organizationParams = editionMetadataParams.extend({ fileAssetId: z.uuid() }).strict();
  const seriesParams = requestSchema_3e842f2ec7;
  const mapWorkSeriesError = (error: unknown): never => {
    if (error instanceof BookWorkSeriesMetadataError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 400
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.CONFLICT,
        error.message,
        error.statusCode
      );
    if (error instanceof BookIsbnWriteError)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.book_metadata_changed_reload_and_35f3957418"),
        409
      );
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["40001", "40P01", "55P03", "SQLITE_BUSY", "SQLITE_LOCKED"].includes(String(error.code))
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.book_metadata_is_busy_reload_c8d6a7a8a1"),
        409
      );
    throw error;
  };
  app.get(
    "/books/works/:workId/series-metadata",
    {
      schema: { params: seriesParams, tags: ["books"] },
    },
    async (req) => {
      try {
        return await getBookWorkSeriesMetadata(db, (req.params as { workId: string }).workId);
      } catch (error) {
        return mapWorkSeriesError(error);
      }
    }
  );
  app.put(
    "/books/works/:workId/series-metadata",
    {
      schema: {
        params: seriesParams,
        body: putBooksWorksByWorkIdSeriesMetadataBodySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req),
        signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null;
      const token = session?.valid ? session.value : null;
      const { workId } = req.params as { workId: string };
      const body = req.body as {
        expectedRevision: string;
        changes: { seriesName: string | null; seriesPosition: number | null };
      };
      try {
        return await saveBookWorkSeriesMetadata(
          db,
          workId,
          body.expectedRevision,
          body.changes,
          async (trx) => {
            const assertSession = async () => {
              const current = token ? await validateSession(trx, token) : null;
              if (!current || current.user.id !== actor.id || current.user.role !== "admin")
                throw new AppError(
                  ErrorCode.FORBIDDEN,
                  applicationMessage(
                    "apiMessage.current_administrator_session_is_unavailable_e481d35e45"
                  ),
                  403
                );
            };
            await assertSession();
            const grant = await runtime.authorizeDatabaseMutation(trx, "books.work.series.edit");
            if (!grant)
              throw new AppError(
                ErrorCode.EFFECT_DENIED,
                applicationMessage("apiMessage.current_policy_denies_book_series_a64d19cc40"),
                403
              );
            assertCapability(grant, "DB_MUTATE", "books.work.series.edit");
            await assertSession();
          }
        );
      } catch (error) {
        return mapWorkSeriesError(error);
      }
    }
  );
  app.post(
    "/books/works/:workId/editions/:editionId/files/:fileAssetId/organization/:planId/cancel",
    {
      schema: {
        params: organizationParams
          .extend({
            planId:
              postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelParamsSchema,
          })
          .strict(),
        body: postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelBodySchema,
        tags: ["books"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req),
        signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null,
        token = session?.valid ? session.value : null;
      const { workId, editionId, fileAssetId, planId } = req.params as z.infer<
        typeof organizationParams
      > & { planId: string };
      const { format, expectedRevision } = req.body as {
        format: z.infer<typeof formatSchema>;
        expectedRevision: string;
      };
      try {
        const result = await cancelBookOrganization(
          db,
          runtime,
          { workIdentityId: workId, editionId, fileAssetId, format },
          planId,
          expectedRevision,
          actor.id,
          async (trx) => {
            const current = token ? await validateSession(trx, token) : null;
            if (!current || current.user.id !== actor.id || current.user.role !== "admin")
              throw new AppError(
                ErrorCode.FORBIDDEN,
                applicationMessage(
                  "apiMessage.current_administrator_session_is_unavailable_23423f2134"
                ),
                403
              );
          }
        );
        return reply.code(200).send(result);
      } catch (error) {
        return mapBookOrganizationError(error);
      }
    }
  );
  app.get(
    "/books/works/:workId/editions/:editionId/files/:fileAssetId/organization/operations",
    {
      schema: {
        params: organizationParams,
        querystring:
          getBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationOperationsQuerySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { workId, editionId, fileAssetId } = req.params as z.infer<typeof organizationParams>;
      const { format } = req.query as { format: z.infer<typeof formatSchema> };
      try {
        return await listBookOrganizations(db, runtime, {
          workIdentityId: workId,
          editionId,
          fileAssetId,
          format,
        });
      } catch (error) {
        return mapBookOrganizationError(error);
      }
    }
  );
  app.post(
    "/books/works/:workId/editions/:editionId/files/:fileAssetId/organization/:planId/recover",
    {
      schema: {
        params: organizationParams
          .extend({
            planId:
              postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelParamsSchema,
          })
          .strict(),
        body: postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelBodySchema,
        tags: ["books"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req),
        signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null,
        token = session?.valid ? session.value : null;
      const { workId, editionId, fileAssetId, planId } = req.params as z.infer<
        typeof organizationParams
      > & { planId: string };
      const { format, expectedRevision } = req.body as {
        format: z.infer<typeof formatSchema>;
        expectedRevision: string;
      };
      try {
        const result = await enqueueBookOrganizationRecovery(
          db,
          runtime,
          { workIdentityId: workId, editionId, fileAssetId, format },
          planId,
          expectedRevision,
          actor.id,
          async (trx) => {
            const current = token ? await validateSession(trx, token) : null;
            if (!current || current.user.id !== actor.id || current.user.role !== "admin")
              throw new AppError(
                ErrorCode.FORBIDDEN,
                applicationMessage(
                  "apiMessage.current_administrator_session_is_unavailable_23423f2134"
                ),
                403
              );
          }
        );
        return reply.code(202).send(result);
      } catch (error) {
        return mapBookOrganizationError(error);
      }
    }
  );
  app.get(
    "/books/works/:workId/editions/:editionId/files/:fileAssetId/organization",
    {
      schema: {
        params: organizationParams,
        querystring:
          getBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationOperationsQuerySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { workId, editionId, fileAssetId } = req.params as z.infer<typeof organizationParams>;
      const { format } = req.query as { format: z.infer<typeof formatSchema> };
      try {
        return await reviewBookOrganization(db, runtime, {
          workIdentityId: workId,
          editionId,
          fileAssetId,
          format,
        });
      } catch (error) {
        return mapBookOrganizationError(error);
      }
    }
  );
  app.post(
    "/books/works/:workId/editions/:editionId/files/:fileAssetId/organization",
    {
      schema: {
        params: organizationParams,
        body: postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelBodySchema,
        tags: ["books"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req),
        signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null,
        token = session?.valid ? session.value : null;
      const { workId, editionId, fileAssetId } = req.params as z.infer<typeof organizationParams>;
      const { format, expectedRevision } = req.body as {
        format: z.infer<typeof formatSchema>;
        expectedRevision: string;
      };
      try {
        const result = await enqueueBookOrganization(
          db,
          runtime,
          { workIdentityId: workId, editionId, fileAssetId, format },
          expectedRevision,
          actor.id,
          async (trx) => {
            const current = token ? await validateSession(trx, token) : null;
            if (!current || current.user.id !== actor.id || current.user.role !== "admin")
              throw new AppError(
                ErrorCode.FORBIDDEN,
                applicationMessage(
                  "apiMessage.current_administrator_session_is_unavailable_23423f2134"
                ),
                403
              );
          }
        );
        return reply.code(202).send(result);
      } catch (error) {
        return mapBookOrganizationError(error);
      }
    }
  );
  app.get(
    "/books/works/:workId/editions/:editionId/import-fulfillments",
    {
      schema: { params: editionMetadataParams, tags: ["books"] },
    },
    async (req) => {
      const { workId, editionId } = req.params as { workId: string; editionId: string };
      try {
        return await listBookImportRecoveries(db, runtime, workId, editionId);
      } catch (error) {
        return mapBookRecoveryError(error);
      }
    }
  );
  app.post(
    "/books/works/:workId/editions/:editionId/import-fulfillments/:planId/recover",
    {
      schema: {
        params: editionMetadataParams.extend({ planId: z.uuid() }).strict(),
        body: postBooksWorksByWorkIdEditionsByEditionIdImportFulfillmentsByPlanIdRecoverBodySchema,
        tags: ["books"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req),
        signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null,
        token = session?.valid ? session.value : null;
      const { workId, editionId, planId } = req.params as {
        workId: string;
        editionId: string;
        planId: string;
      };
      const { expectedRevision } = req.body as { expectedRevision: string };
      try {
        const result = await enqueueBookImportRecovery(
          db,
          runtime,
          {
            domain: "book",
            planId,
            editionId,
            workIdentityId: workId,
            actorId: actor.id,
            expectedRevision,
          },
          async (trx) => {
            const current = token ? await validateSession(trx, token) : null;
            if (!current || current.user.id !== actor.id || current.user.role !== "admin")
              throw new AppError(
                ErrorCode.FORBIDDEN,
                applicationMessage(
                  "apiMessage.current_administrator_session_is_unavailable_23423f2134"
                ),
                403
              );
          }
        );
        return reply.status(202).send(result);
      } catch (error) {
        return mapBookRecoveryError(error);
      }
    }
  );
  const mapEditionMetadataError = (error: unknown): never => {
    if (error instanceof BookEditionMetadataError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 400
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.CONFLICT,
        error.message,
        error.statusCode
      );
    throw error;
  };
  app.get(
    "/books/works/:workId/editions/:editionId/metadata",
    {
      schema: { params: editionMetadataParams, tags: ["books"] },
    },
    async (req) => {
      const { workId, editionId } = req.params as { workId: string; editionId: string };
      try {
        return await getBookEditionMetadata(db, workId, editionId);
      } catch (error) {
        mapEditionMetadataError(error);
      }
    }
  );
  const editionNameValue = requestSchema_508b9c0dfd;
  app.put(
    "/books/works/:workId/editions/:editionId/metadata",
    {
      schema: {
        params: editionMetadataParams,
        body: z
          .object({
            expectedRevision: putBooksWorksByWorkIdEditionsByEditionIdMetadataBodySchema,
            changes: z.object({ editionName: editionNameValue }).strict(),
          })
          .strict(),
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { workId, editionId } = req.params as { workId: string; editionId: string };
      const body = req.body as {
        expectedRevision: string;
        changes: { editionName: string | null };
      };
      try {
        return await saveBookEditionNameMetadata(
          db,
          workId,
          editionId,
          body.expectedRevision,
          body.changes.editionName
        );
      } catch (error) {
        mapEditionMetadataError(error);
      }
    }
  );
  const languageValue = z.unknown().transform((value, ctx) => {
    try {
      return validateBookEditionLanguage(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "Use a language code or explicitly clear it." });
      return z.NEVER;
    }
  });
  app.get(
    "/books/works/:workId/editions/:editionId/language-metadata",
    {
      schema: { params: editionMetadataParams, tags: ["books"] },
    },
    async (req) => {
      const { workId, editionId } = req.params as { workId: string; editionId: string };
      try {
        return await getBookEditionLanguageMetadata(db, workId, editionId);
      } catch (error) {
        mapEditionMetadataError(error);
      }
    }
  );
  app.put(
    "/books/works/:workId/editions/:editionId/language-metadata",
    {
      schema: {
        params: editionMetadataParams,
        body: z
          .object({
            expectedRevision: putBooksWorksByWorkIdEditionsByEditionIdMetadataBodySchema,
            changes: z.object({ language: languageValue }).strict(),
          })
          .strict(),
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { workId, editionId } = req.params as { workId: string; editionId: string };
      const body = req.body as { expectedRevision: string; changes: { language: string | null } };
      try {
        return await saveBookEditionLanguageMetadata(
          db,
          workId,
          editionId,
          body.expectedRevision,
          body.changes.language,
          async (trx) => {
            if (!(await runtime.authorizeDatabaseMutation(trx, "books.edition.language.edit")))
              throw new AppError(
                ErrorCode.EFFECT_DENIED,
                applicationMessage("apiMessage.current_runtime_policy_denies_edition_9f6d7270ff"),
                403
              );
          }
        );
      } catch (error) {
        mapEditionMetadataError(error);
      }
    }
  );
  app.get(
    "/books/works/:workId/editions/:editionId/isbn-metadata",
    {
      schema: { params: editionMetadataParams, tags: ["books"] },
    },
    async (req) => {
      const { workId, editionId } = req.params as { workId: string; editionId: string };
      try {
        return await getBookEditionIsbnMetadata(db, workId, editionId);
      } catch (error) {
        return mapEditionMetadataError(error);
      }
    }
  );
  const isbnValue = z.unknown().transform((value, ctx) => {
    try {
      return validateBookEditionIsbn(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "Use a valid ISBN or explicitly clear it." });
      return z.NEVER;
    }
  });
  app.put(
    "/books/works/:workId/editions/:editionId/isbn-metadata",
    {
      schema: {
        params: editionMetadataParams,
        body: z
          .object({
            expectedRevision: putBooksWorksByWorkIdEditionsByEditionIdMetadataBodySchema,
            changes: z.object({ isbn: isbnValue }).strict(),
          })
          .strict(),
        tags: ["books"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null;
      const token = session?.valid ? session.value : null;
      const { workId, editionId } = req.params as { workId: string; editionId: string };
      const body = req.body as { expectedRevision: string; changes: { isbn: string | null } };
      try {
        return await saveBookEditionIsbnMetadata(
          db,
          workId,
          editionId,
          body.expectedRevision,
          body.changes.isbn,
          async (trx) => {
            const assertSession = async () => {
              const current = token ? await validateSession(trx, token) : null;
              if (!current || current.user.id !== actor.id || current.user.role !== "admin")
                throw new AppError(
                  ErrorCode.FORBIDDEN,
                  applicationMessage(
                    "apiMessage.current_administrator_session_is_unavailable_e481d35e45"
                  ),
                  403
                );
            };
            await assertSession();
            if (!(await runtime.authorizeDatabaseMutation(trx, "books.edition.isbn.edit")))
              throw new AppError(
                ErrorCode.EFFECT_DENIED,
                applicationMessage("apiMessage.current_runtime_policy_denies_edition_aba69b8c45"),
                403
              );
            await assertSession();
          }
        );
      } catch (error) {
        return mapEditionMetadataError(error);
      }
    }
  );
  const mapTargetError = (error: unknown): never => {
    if (error instanceof BookTargetError)
      throw new AppError(
        error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
        error.message,
        error.statusCode
      );
    throw error;
  };

  app.get("/books/formats", { schema: { tags: ["books"] } }, async () => ({
    formats: SUPPORTED_FORMATS,
  }));

  const searchCatalogue = createBookCatalogueSearch();
  /** Catalogue discovery is a governed provider read and never mutates the library. */
  app.get(
    "/books/search",
    {
      schema: {
        querystring: getBooksSearchQuerySchema,
        tags: ["books"],
      },
    },
    async (req, reply) => {
      const { q, limit } = req.query as { q: string; limit: number };
      reply.header("cache-control", "private, no-store");
      if (!runtime.openLibrary) return { configured: false, provider: "openlibrary", results: [] };
      const { hits, cached } = await searchCatalogue(
        runtime.openLibrary, runtime.metadataGovernor, req.sessionUser?.id, q, limit
      );
      if (cached) reply.header("x-mediarr-book-catalogue", "cached");
      const results = [];
      for (const hit of hits) {
        const identity = await resolveProviderBook(db, hit.olid);
        results.push({
          ...hit,
          coverUrl: searchArtworkUrl(db, hit.coverUrl),
          ...identity,
        });
      }
      return { configured: true, provider: "openlibrary", results };
    }
  );

  /**
   * Add an abstract Work from provider identity and declare the formats that make it wanted.
   * Open Library Work id is an alias, never the Mediarr primary key. Repeating the same provider
   * identity is idempotent and never creates a duplicate Work.
   */
  app.post(
    "/books",
    {
      schema: {
        body: postBooksBodySchema,
        tags: ["books"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        olid: string;
        title: string;
        author: string;
        firstPublishedYear?: number | null;
        formats: {
          format: DesiredFormat;
          requirement: "required" | "optional";
          qualityProfileId?: string | null;
        }[];
      };
      const result = await addProviderBook(db, body, async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "books.add")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.current_runtime_policy_denies_book_583342feec"),
            403
          );
      }).catch(mapTargetError);
      reply.code(result.existed ? 200 : 201);
      return result;
    }
  );

  function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
      const id = key(row);
      const group = groups.get(id);
      if (group) group.push(row);
      else groups.set(id, [row]);
    }
    return groups;
  }

  /** Authors with their works and per-format state — the Books library view. */
  app.get("/books/authors", { schema: { tags: ["books"] } }, async () => {
    const authors = await db.selectFrom("authors").selectAll().orderBy("sort_name").execute();
    const works = await db.selectFrom("works").selectAll().execute();
    const [authorSizes, workSizes] = await Promise.all([
      libraryDiskSizes(
        db,
        "author",
        authors.map((a) => a.identity_id)
      ),
      libraryDiskSizes(
        db,
        "work",
        works.map((w) => w.identity_id)
      ),
    ]);
    const targets = await db.selectFrom("book_format_targets").selectAll().execute();
    // OM032 — the languages of a work's own editions, for the library's language column/filter
    const editionLanguages = await db
      .selectFrom("book_editions")
      .select(["work_identity_id", "language"])
      .where("language", "is not", null)
      .execute();
    const languagesByWork = new Map<string, Set<string>>();
    for (const row of editionLanguages) {
      const code = row.language?.trim().toLowerCase();
      if (!code) continue;
      const set = languagesByWork.get(row.work_identity_id) ?? new Set<string>();
      set.add(code);
      languagesByWork.set(row.work_identity_id, set);
    }
    const posters = await artworkPresence(
      db,
      works.map((work) => work.identity_id),
      "poster"
    );
    // Group once, so each author and work looks up its rows instead of scanning every row again.
    // Order within a group stays the order the rows were read in.
    const worksByAuthor = groupBy(works, (work) => work.author_identity_id);
    const targetsByWork = groupBy(targets, (target) => target.work_identity_id);
    return {
      authors: authors.map((a) => ({
        identityId: a.identity_id,
        sizeBytes: authorSizes.get(a.identity_id) ?? null,
        name: a.name,
        monitored: Number(a.monitored) === 1,
        monitoring: bookAuthorMonitoring(a.monitored),
        works: (worksByAuthor.get(a.identity_id) ?? []).map((w) => ({
          identityId: w.identity_id,
          sizeBytes: workSizes.get(w.identity_id) ?? null,
          title: w.title,
          seriesName: w.series_name,
          seriesPosition: w.series_position,
          year: w.first_published_year,
          monitored: Number(w.monitored) === 1,
          monitoring: bookWorkMonitoring(w.monitored, a.monitored),
          posterUrl: posters.has(w.identity_id) ? `/api/v1/artwork/poster/${w.identity_id}` : null,
          languages: [...(languagesByWork.get(w.identity_id) ?? [])].sort(),
          formats: (targetsByWork.get(w.identity_id) ?? []).map((t) => ({
            format: t.format,
            requirement: t.requirement,
            state: t.state,
            monitored: Number(t.monitored) === 1,
            editionId: t.edition_id,
            qualityProfileId: t.quality_profile_id,
          })),
        })),
      })),
    };
  });

  app.get(
    "/books/works/:id",
    { schema: { params: getBooksWorksByIdParamsSchema, tags: ["books"] } },
    async (req) => {
      const readScope = await currentVideoComparisonScope(req, db);
      const { id } = req.params as { id: string };
      const work = await repo.getWork(id);
      if (!work)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.work_not_found_c79672454d"),
          404
        );
      const targets = await runtime.bookMonitoring.targetsFor(id);
      const author = await db
        .selectFrom("authors")
        .selectAll()
        .where("identity_id", "=", (work as { authorIdentityId?: string }).authorIdentityId ?? "")
        .executeTakeFirst();
      const [metadataRows, candidateRows, posters, sizes, audiobookEditions] = await Promise.all([
        db
          .selectFrom("metadata_fields")
          .selectAll()
          .where("identity_id", "=", id)
          .orderBy("field")
          .limit(200)
          .execute(),
        db
          .selectFrom("metadata_field_candidates")
          .selectAll()
          .where("identity_id", "=", id)
          .orderBy("field")
          .orderBy("fetched_at", "desc")
          .limit(1_000)
          .execute(),
        artworkPresence(db, [id], "poster"),
        libraryDiskSizes(db, "work", [id]),
        // SN106: the same work as an audiobook in the library (bounded)
        db
          .selectFrom("audiobook_editions")
          .select("identity_id")
          .where("work_identity_id", "=", id)
          .orderBy("identity_id")
          .limit(5)
          .execute(),
      ]);
      const documentFacts = await projectBookDocumentFacts(
        db,
        work.editions.flatMap((edition) =>
          edition.assets.map((asset) => ({ ...asset.file, editionId: edition.id, format: asset.format }))
        ),
        () => runtime.workbench.roots()
      );
      const bibliographicFacts = await projectBookEditionFacts(db, id, work.editions);
      const matchingEditions = new Map<string, Set<string>>();
      const uncertainFormats = new Set<string>();
      for (const edition of work.editions) for (const asset of edition.assets) {
        if (asset.file.missing_since !== null) continue;
        const format = asset.format.toLowerCase();
        if (documentFacts.get(asset.file.id)?.status !== "verified") { uncertainFormats.add(format); continue; }
        const owners = matchingEditions.get(format) ?? new Set<string>();
        owners.add(edition.id); matchingEditions.set(format, owners);
      }
      if ((await currentVideoComparisonScope(req, db)).key !== readScope.key)
        throw new AppError(
          ErrorCode.FORBIDDEN,
          "Current account or privacy scope changed. Reload the book.",
          403
        );
      return {
        work: {
          ...work,
          sizeBytes: sizes.get(id) ?? null,
          editions: work.editions.map((edition) => {
            const current = [
              ...new Map(edition.assets.map((asset) => [asset.file.id, asset.file])).values(),
            ].filter((file) => file.missing_since === null);
            const bytes = current.map((file) => Number(file.size_bytes));
            const total = bytes.reduce((sum, value) => sum + value, 0);
            return {
              ...edition,
              bibliographicFacts: bibliographicFacts.get(edition.id) ?? null,
              matchingFileFormats: [...matchingEditions].filter(([format, owners]) => !uncertainFormats.has(format) && owners.size === 1 && owners.has(edition.id)).map(([format]) => format),
              assets: edition.assets.map((asset) => ({
                ...asset,
                file: {
                  ...asset.file,
                  media_info: publicBookMediaInfo(asset.file.media_info),
                  sizeBytes:
                    Number.isSafeInteger(Number(asset.file.size_bytes)) &&
                    Number(asset.file.size_bytes) >= 0
                      ? Number(asset.file.size_bytes)
                      : null,
                  documentFacts: documentFacts.get(asset.file.id) ?? null,
                },
              })),
              sizeBytes:
                bytes.some((value) => !Number.isFinite(value) || value < 0) ||
                !Number.isFinite(total)
                  ? null
                  : total,
            };
          }),
        },
        author: author
          ? {
              identityId: author.identity_id,
              name: author.name,
              monitoring: bookAuthorMonitoring(author.monitored),
            }
          : null,
        formats: targets,
        alsoAsAudiobook: audiobookEditions.map((edition) => ({ id: edition.identity_id })),
        resourceRef: bookResourceRef(id, null),
        posterUrl: posters.has(id) ? `/api/v1/artwork/poster/${id}` : null,
        metadata: metadataRows.map((field) => ({
          field: field.field,
          value: parseStoredValue(field.value),
          sourceProvider: field.source_provider,
          sourceId: field.source_id,
          fetchedAt: field.fetched_at,
          confidence: field.confidence,
          locked: Number(field.locked) === 1,
          stale: Number(field.stale) === 1,
          candidates: candidateRows
            .filter((candidate) => candidate.field === field.field)
            .map((candidate) => ({
              value: parseStoredValue(candidate.value),
              sourceProvider: candidate.source_provider,
              fetchedAt: candidate.fetched_at,
              confidence: candidate.confidence,
            })),
        })),
      };
    }
  );

  // OM031: announced works (this year or later) of followed authors, from stored publication years.
  app.get("/books/upcoming", { schema: { tags: ["books"] } }, () => listBookUpcoming(db));

  // OM029: decide a metadata conflict per field (keep current or take one provider's candidate).
  app.post(
    "/books/works/:id/metadata-conflicts",
    {
      schema: { params: getBooksWorksByIdParamsSchema, body: bookMetadataConflictBody, tags: ["books"] },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      if (!(await runtime.authorizeDatabaseMutation(db, "books.metadata.conflict")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
          503
        );
      const result = await resolveBookMetadataConflicts(db, id, req.body as BookMetadataConflictBody);
      await runtime.events.append("metadata.conflict.resolved", {
        correlationId: req.id,
        resourceRef: bookResourceRef(id, null),
        payload: { resolved: result.resolved, by: actor.id },
      });
      return result;
    }
  );

  const authorMetadataParams = requestSchema_ec29ef3386;
  const authorName = requestSchema_f4e26f8c89;
  const mapAuthorMetadataError = (error: unknown): never => {
    if (error instanceof AuthorMetadataError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 409
            ? ErrorCode.CONFLICT
            : ErrorCode.VALIDATION_FAILED,
        error.message,
        error.statusCode
      );
    throw error;
  };
  app.get(
    "/books/authors/:id/metadata",
    {
      schema: { params: authorMetadataParams, tags: ["books"] },
    },
    async (req) => {
      try {
        return await getAuthorMetadata(db, (req.params as { id: string }).id);
      } catch (error) {
        mapAuthorMetadataError(error);
      }
    }
  );
  app.put(
    "/books/authors/:id/metadata",
    {
      schema: {
        params: authorMetadataParams,
        body: z
          .object({
            expectedRevision: putBooksWorksByWorkIdEditionsByEditionIdMetadataBodySchema,
            changes: z
              .object({ name: authorName.optional(), sortName: authorName.optional() })
              .strict()
              .refine((value) => value.name !== undefined || value.sortName !== undefined),
          })
          .strict(),
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as {
        expectedRevision: string;
        changes: { name?: string; sortName?: string };
      };
      try {
        return await saveAuthorMetadata(
          db,
          (req.params as { id: string }).id,
          body.expectedRevision,
          body.changes
        );
      } catch (error) {
        mapAuthorMetadataError(error);
      }
    }
  );

  app.put(
    "/books/authors/:id/monitoring",
    {
      schema: {
        params: putBooksAuthorsByIdMonitoringParamsSchema,
        body: putBooksAuthorsByIdMonitoringBodySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return setBookAuthorMonitoring(
        db,
        id,
        req.body as { expectedMonitored: boolean; monitored: boolean }
      );
    }
  );

  app.put(
    "/books/works/:id/monitoring",
    {
      schema: {
        params: putBooksAuthorsByIdMonitoringParamsSchema,
        body: putBooksWorksByIdMonitoringBodySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return setBookWorkMonitoring(db, id, req.body as BookWorkMonitoringInput);
    }
  );

  app.put(
    "/books/works/:id/editions/:editionId/monitoring",
    {
      schema: {
        params: putBooksWorksByIdEditionsByEditionIdMonitoringParamsSchema,
        body: putBooksWorksByIdEditionsByEditionIdMonitoringBodySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, editionId } = req.params as { id: string; editionId: string };
      return setBookEditionMonitoring(db, id, editionId, req.body as BookEditionMonitoringInput);
    }
  );

  app.post(
    "/books/works/:id/series-follow",
    {
      schema: {
        params: getBooksWorksByIdParamsSchema,
        body: postBooksWorksByIdSeriesFollowBodySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = postBooksWorksByIdSeriesFollowBodySchema.parse(req.body);
      const authorize = currentAdminDatabaseWrite(
        req,
        runtime,
        "books.series.follow",
        `book:${id}`
      );
      try {
        return await db.transaction().execute(async (trx) => {
          await authorize(trx);
          const monitoring = new BookMonitoringService(trx);
          const current = await monitoring.targetsFor(id);
          if (!current.some((target) => target.requirement === "required"))
            throw new AppError(
              ErrorCode.CONFLICT,
              "Choose and review desired formats before following this work",
              409
            );
          const change = await setBookWorkMonitoring(trx, id, {
            expectedMonitored: body.expectedWorkMonitored,
            expectedAuthorId: body.expectedAuthorId,
            expectedAuthorMonitored: body.expectedAuthorMonitored,
            monitored: body.follow,
          });
          const formats = await monitoring.setTargets(
            id,
            current.map((target) => ({
              format: target.format,
              requirement: target.requirement,
              editionId: target.editionId,
              qualityProfileId: target.qualityProfileId,
              monitored: target.requirement === "required" ? body.follow : target.monitored,
            })),
            body.expectedTargets,
            authorize,
            validateBookProfileAssignment
          );
          return {
            ok: true as const,
            workId: id,
            authorId: body.expectedAuthorId,
            follow: body.follow,
            monitoring: change.monitoring,
            formats,
          };
        });
      } catch (error) {
        mapTargetError(error);
      }
    }
  );

  app.put(
    "/books/works/:id/formats",
    {
      schema: {
        params: getBooksWorksByIdParamsSchema,
        body: putBooksWorksByIdFormatsBodySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as {
        expectedTargets: BookFormatIntentSnapshot[];
        formats: {
          format: DesiredFormat;
          requirement: "required" | "optional";
          editionId?: string | null;
          qualityProfileId: string | null;
          monitored: boolean;
        }[];
      };
      const work = await db
        .selectFrom("works")
        .select(["identity_id"])
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!work)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.work_not_found_c79672454d"),
          404
        );
      try {
        return {
          formats: await runtime.bookMonitoring.setTargets(
            id,
            body.formats.map((f) => ({
              format: f.format,
              requirement: f.requirement,
              editionId: f.editionId ?? null,
              qualityProfileId: f.qualityProfileId,
              monitored: f.monitored,
            })),
            body.expectedTargets,
            async (trx) => {
              if (!(await runtime.authorizeDatabaseMutation(trx, "books.formats.edit")))
                throw new AppError(
                  ErrorCode.EFFECT_DENIED,
                  applicationMessage("apiMessage.current_runtime_policy_denies_book_37330dbbb2"),
                  403
                );
            },
            validateBookProfileAssignment
          ),
        };
      } catch (error) {
        mapTargetError(error);
      }
    }
  );

  app.put(
    "/books/works/:id/formats/:format/edition",
    {
      schema: {
        params: putBooksWorksByIdFormatsByFormatEditionParamsSchema,
        body: putBooksWorksByIdFormatsByFormatEditionBodySchema,
        tags: ["books"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, format } = req.params as { id: string; format: DesiredFormat };
      const body = req.body as {
        targetId: string;
        expectedEditionId: string | null;
        editionId: string | null;
      };
      try {
        return { formats: await runtime.bookMonitoring.setEdition(id, format, body) };
      } catch (error) {
        mapTargetError(error);
      }
    }
  );

  app.get("/books/wanted", { schema: { tags: ["books"] } }, async () => ({
    wanted: await runtime.bookMonitoring.wanted(500),
  }));

  app.post(
    "/books/works/:id/refresh",
    { schema: { params: getBooksWorksByIdParamsSchema, tags: ["books"] } },
    async (req) => {
      authorizeAction(req, "JOB_CONTROL");
      const { id } = req.params as { id: string };
      return { formats: await runtime.bookMonitoring.recompute(id) };
    }
  );

  app.post(
    "/books/works/:id/search",
    {
      schema: {
        params: getBooksWorksByIdParamsSchema,
        body: postBooksWorksByIdSearchBodySchema,
        tags: ["books"],
      },
    },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { id } = req.params as { id: string };
      const body = req.body as {
        format: DesiredFormat;
        editionId?: string | null;
        targetId?: string | null;
      };
      const resourceRef = bookResourceRef(id, body.editionId ?? null);
      let jobId: string;
      try {
        jobId = await db.transaction().execute(async (trx) => {
          await lockBookIsbnWrite(trx);
          await assertBookTarget(trx, id, body.editionId ?? null);
          const monitoring = new BookMonitoringService(trx);
          const read = () =>
            monitoring.acquisitionIntent(resourceRef, body.format, body.targetId ?? null, true);
          const changed = () =>
            new BookTargetError(
              "The configured format changed. Refresh and review its exact target before searching.",
              409
            );
          const before = await read();
          if (!before) throw changed();
          const queued = await runtime.engine.enqueueInTransaction(
            trx,
            "books.acquire",
            {
              resourceRef,
              format: body.format,
              targetId: body.targetId ?? null,
            },
            { resourceRef }
          );
          const after = await read();
          if (!after || after.snapshot !== before.snapshot) throw changed();
          return queued.id;
        });
      } catch (error) {
        if (error instanceof BookIsbnWriteError)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        return mapTargetError(error);
      }
      reply.code(202);
      return { queued: true, jobId, resourceRef, format: body.format };
    }
  );
}

function parseStoredValue(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}
