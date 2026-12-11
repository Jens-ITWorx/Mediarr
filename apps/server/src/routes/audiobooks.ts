import type { AudiobookDetailResponse } from "@mediarr/contracts/list-responses";
import {
  applyChapterEvidence,
  assertAudiobookChapterMetadataWritable,
  AudiobookAuthorConflictError,
  AudiobookChapterConflict,
  AudiobookChapterMetadataError,
  AudiobookEditionIdentityError,
  AudiobookFulfillmentConflict,
  AudiobookPublicationDateError,
  AudiobookPublisherError,
  AudiobookRepository,
  AudiobookSubtitleError,
  getAudiobookChapterMetadata,
  getAudiobookEditionIdentityMetadata,
  getAudiobookPublicationDateMetadata,
  getAudiobookPublisherMetadata,
  getAudiobookSubtitleMetadata,
  isAudiobookIdentityContention,
  lockAudiobookEdition,
  lockAudiobookImportParents,
  MAX_AUDIOBOOK_PART_COUNT,
  namespaceFor,
  readAudiobookDesiredAssignment,
  readOpenAudiobookRepresentationWish,
  requireAudiobookMetadata,
  saveAudiobookEditionIdentityMetadata,
  saveAudiobookPublicationDateMetadata,
  saveAudiobookPublisherMetadata,
  saveAudiobookSubtitleMetadata,
  validateAudiobookPublicationDate,
  validateAudiobookPublisher,
  validateAudiobookSubtitle,
  validateChapters,
  type AudiobookIdentifier,
  type ChapterRecord,
} from "@mediarr/audiobooks";
import {
  AppError,
  AudiobookDesiredGenerationConfirmSchema,
  AudiobookDesiredGenerationQuerySchema,
  AudiobookDesiredReconfigurationWriteSchema,
  AudiobookDesiredSettingsQuerySchema,
  AudiobookDesiredSettingsWriteSchema,
  canonicalBookIsbn,
  ErrorCode,
  parseAudiobookEditionIdentityChanges,
  validAudiobookIdentityLanguage,
  validAudiobookIdentityNarrators,
  type AudiobookDesiredAssignmentValues,
  type AudiobookDesiredSettingsQuery,
  type AudiobookDesiredSettingsWrite,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postAudiobooksBodySchema,
  getAudiobooksByIdQualityPolicyQuerySchema,
  putAudiobooksByIdSubtitleMetadataBodySchema,
  putAudiobooksByIdQualityPolicyBodySchema,
  postAudiobooksBodySchema_275a,
  postAudiobooksBodySchema_4bec,
  postAudiobooksBodySchema_ce17,
  putAudiobooksByIdMonitoringParamsSchema,
  putAudiobooksByIdChaptersBodySchema,
  postAudiobooksBodySchema_308d,
  postAudiobooksBodySchema_31d4,
  postAudiobooksByIdPublishBodySchema,
  postAudiobooksByIdRepresentationsByRepIdM4bParamsSchema,
  getAudiobooksByIdPublicationDateMetadataQuerySchema,
  postAudiobooksBodySchema_d49b,
  putAudiobooksByIdMonitoringBodySchema,
  postAudiobooksByIdImportBodySchema,
  postAudiobooksUpgradeDetectionBodySchema,
  requestSchema_7dfad0fa2e,
  postAudiobooksBodySchema_6bf0,
  requestSchema_96101dbec7,
  postAudiobooksByIdRepresentationWishesBodySchema,
  requestSchema_a02d6bff1c,
  putAudiobooksByIdDesiredReconfigurationQuerySchema,
  postAudiobooksByIdRepresentationsByRepIdRetirementBodySchema,
  getAudiobooksByIdParamsSchema,
  postAudiobooksByIdImportFulfillmentsByPlanIdRecoverParamsSchema,
  requestSchema_ec29ef3386,
  getAudiobooksSearchQuerySchema,
  postAudiobooksByIdRepresentationsByRepIdM4bBodySchema,
} from "@mediarr/contracts/requests/audiobooks";
import {
  BookIsbnWriteError,
  isPostgresDb,
  lockBookIsbnWrite,
  nowIso,
  type Db,
} from "@mediarr/database";
import {
  BookIsbnAdmissionError,
  hasLegacyPendingAudiobookImport,
  withBookIsbnAdmission,
} from "@mediarr/domain";
import { assertCapability, EffectCapabilityError } from "@mediarr/effects";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash } from "node:crypto";
import {
  audiobookAudioFacts,
  readAudiobookAudioWarningPolicy,
  saveAudiobookAudioWarningPolicy,
} from "../services/audiobookAudioFacts.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import path from "node:path";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { audiobookVersions } from "../services/audiobookVersions.js";
import { AudiobookDesiredGenerationService } from "../services/audiobookDesiredGeneration.js";
import {
  reviewAudiobookDesiredReconfiguration,
  saveAudiobookDesiredReconfiguration,
} from "../services/audiobookDesiredReconfiguration.js";
import {
  reviewAudiobookDesiredSettings,
  saveAudiobookDesiredSettings,
} from "../services/audiobookDesiredSettings.js";
import {
  reviewAudiobookQualityAssignment,
  saveAudiobookQualityAssignment,
} from "../services/audiobookQualityAssignment.js";
import {
  audiobookRepresentationPlan,
  cancelAudiobookRepresentationWish,
  createAudiobookRepresentationWish,
  detectAudiobookUpgrades,
  retireAudiobookRepresentationReviewed,
  reviewAudiobookRepresentationRetirement,
} from "../services/audiobookRepresentationWishes.js";
import { lockAudioWriteAuthority } from "../services/audioWriteAuthority.js";
import { libraryDiskSizes } from "../services/library-disk-size.js";
import { MfaPolicyService } from "../services/mfaPolicy.js";
import {
  audiobookRepresentationStates,
  type SharedRepresentationState,
} from "../services/representationState.js";
import type { Runtime } from "../services/runtime.js";
import { SESSION_COOKIE, validateSession } from "../services/sessions.js";
import { artworkPresence, searchArtworkUrl, selectedArtworkUrls } from "./artwork.js";

/** Unknown or corrupt parent state never becomes an enabled operator control. */
async function editionMonitoring(db: Db, id: string) {
  const row = await db
    .selectFrom("audiobook_editions as edition")
    .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
    .innerJoin("authors as author", "author.identity_id", "work.author_identity_id")
    .select([
      "edition.monitored as edition",
      "work.monitored as work",
      "author.monitored as author",
    ])
    .where("edition.identity_id", "=", id)
    .executeTakeFirst();
  if (!row || ![row.edition, row.work, row.author].every((value) => value === 0 || value === 1))
    return null;
  return {
    edition: row.edition === 1,
    work: row.work === 1,
    author: row.author === 1,
    effective: row.edition === 1 && row.work === 1 && row.author === 1,
  };
}

/** Audiobooks API: Author → Work → Edition → Representation, composed on shared jobs/storage/publishing. */
export function registerAudiobookRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get(
    "/audiobooks/audio-warning-policy",
    { schema: { tags: ["audiobooks"] } },
    async (req) => {
      const scope = await currentVideoComparisonScope(req, db);
      const policy = await readAudiobookAudioWarningPolicy(db);
      if ((await currentVideoComparisonScope(req, db)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed.", 403);
      return policy;
    }
  );
  app.put(
    "/audiobooks/audio-warning-policy",
    { schema: {
      tags: ["audiobooks"],
      body: z.object({ minimumBitrateKbps: z.number().int().min(0).max(1024), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    } },
    async (req) => {
      const authorize = currentAdminDatabaseWrite(req, runtime, "audiobooks.audio-warning-policy.edit");
      return saveAudiobookAudioWarningPolicy(
        db,
        req.body as { minimumBitrateKbps: number; expectedRevision: string },
        authorize
      );
    }
  );
  app.post(
    "/audiobooks/:id/audio-analysis",
    { schema: { tags: ["audiobooks"], params: getAudiobooksByIdParamsSchema, body: z.object({}).strict() } },
    async (req, reply) => {
      const actor = requireAdmin(req), { id } = req.params as { id: string };
      const authorize = currentAdminDatabaseWrite(req, runtime, "audiobooks.audio-analysis.enqueue");
      const jobId = await db.transaction().execute(async (trx) => {
        await authorize(trx);
        if (!await trx.selectFrom("audiobook_editions").select("identity_id").where("identity_id", "=", id).executeTakeFirst())
          throw new AppError(ErrorCode.NOT_FOUND, "Audiobook edition not found.", 404);
        const queued = await runtime.engine.enqueueInTransaction(
          trx,
          "audiobooks.audio-analyze",
          { editionId: id },
          { actorUserId: actor.id, resourceRef: `audiobook-edition:${id}`, idempotencyKey: `audiobook-audio-analysis:${id}` }
        );
        await authorize(trx);
        return queued.id;
      });
      return reply.code(202).send({ jobId });
    }
  );
  const subtitleParams = requestSchema_ec29ef3386;
  const subtitleError = (error: unknown): never => {
    if (error instanceof AudiobookSubtitleError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 400
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.CONFLICT,
        error.message,
        error.statusCode,
        error.reason ? { reason: error.reason } : undefined
      );
    if (error instanceof EffectCapabilityError)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.current_runtime_policy_denies_audiobook_1bde9cb793"),
        403
      );
    throw error;
  };
  app.get(
    "/audiobooks/:id/subtitle-metadata",
    { schema: { params: subtitleParams, tags: ["audiobooks"] } },
    async (req) => {
      try {
        return await getAudiobookSubtitleMetadata(db, (req.params as { id: string }).id);
      } catch (error) {
        subtitleError(error);
      }
    }
  );
  const subtitleValue = z.unknown().transform((value, ctx) => {
    try {
      return validateAudiobookSubtitle(value);
    } catch {
      ctx.addIssue({
        code: "custom",
        message:
          "Use a nonblank subtitle of at most 500 characters without control characters, or explicitly clear it.",
      });
      return z.NEVER;
    }
  });
  app.put(
    "/audiobooks/:id/subtitle-metadata",
    {
      schema: {
        params: subtitleParams,
        body: z
          .object({
            expectedRevision: putAudiobooksByIdSubtitleMetadataBodySchema,
            changes: z.object({ subtitle: subtitleValue }).strict(),
          })
          .strict(),
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null;
      const token = session?.valid ? session.value : null;
      const body = req.body as { expectedRevision: string; changes: { subtitle: string | null } };
      try {
        return await saveAudiobookSubtitleMetadata(
          db,
          (req.params as { id: string }).id,
          body.expectedRevision,
          body.changes.subtitle,
          async (trx) => {
            const assertCurrentAuthority = async () => {
              const current = token ? await validateSession(trx, token) : null;
              if (!current || current.user.id !== actor.id || current.user.role !== "admin")
                throw new AppError(
                  ErrorCode.FORBIDDEN,
                  applicationMessage(
                    "apiMessage.current_administrator_session_is_unavailable_e481d35e45"
                  ),
                  403
                );
              const policy = await trx
                .selectFrom("app_settings")
                .select("key")
                .where("key", "=", "runtime.denyAllSideEffects")
                .where("value", "=", "0")
                .executeTakeFirst();
              if (!policy)
                throw new AppError(
                  ErrorCode.FORBIDDEN,
                  applicationMessage(
                    "apiMessage.current_runtime_policy_denies_audiobook_1bde9cb793"
                  ),
                  403
                );
            };
            await assertCurrentAuthority();
            const grant = await runtime.authorizeDatabaseMutation(
              trx,
              "audiobooks.edition.subtitle.edit"
            );
            await assertCurrentAuthority();
            assertCapability(grant, "DB_MUTATE", "audiobooks.edition.subtitle.edit");
          }
        );
      } catch (error) {
        subtitleError(error);
      }
    }
  );
  const publicationDateParams = requestSchema_ec29ef3386;
  const publicationDateError = (error: unknown): never => {
    if (error instanceof AudiobookPublicationDateError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 400
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.CONFLICT,
        error.message,
        error.statusCode,
        error.reason ? { reason: error.reason } : undefined
      );
    if (error instanceof EffectCapabilityError)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.current_runtime_policy_denies_audiobook_d2c943549e"),
        403
      );
    throw error;
  };
  app.get(
    "/audiobooks/:id/publication-date-metadata",
    {
      schema: {
        params: publicationDateParams,
        querystring: getAudiobooksByIdPublicationDateMetadataQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      try {
        return await getAudiobookPublicationDateMetadata(db, (req.params as { id: string }).id);
      } catch (error) {
        publicationDateError(error);
      }
    }
  );
  const publicationDateValue = z.unknown().transform((value, ctx) => {
    try {
      return validateAudiobookPublicationDate(value);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "Use a real YYYY, YYYY-MM or YYYY-MM-DD date, or explicitly clear it.",
      });
      return z.NEVER;
    }
  });
  app.put(
    "/audiobooks/:id/publication-date-metadata",
    {
      schema: {
        params: publicationDateParams,
        querystring: getAudiobooksByIdPublicationDateMetadataQuerySchema,
        body: z
          .object({
            expectedRevision: putAudiobooksByIdSubtitleMetadataBodySchema,
            changes: z.object({ publicationDate: publicationDateValue }).strict(),
          })
          .strict(),
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null;
      const token = session?.valid ? session.value : null;
      const body = req.body as {
        expectedRevision: string;
        changes: { publicationDate: string | null };
      };
      try {
        return await saveAudiobookPublicationDateMetadata(
          db,
          (req.params as { id: string }).id,
          body.expectedRevision,
          body.changes.publicationDate,
          async (trx) => {
            const assertCurrentAuthority = async () => {
              const current = token ? await validateSession(trx, token) : null;
              if (!current || current.user.id !== actor.id || current.user.role !== "admin")
                throw new AppError(
                  ErrorCode.FORBIDDEN,
                  applicationMessage(
                    "apiMessage.current_administrator_session_is_unavailable_e481d35e45"
                  ),
                  403
                );
              const policy = await trx
                .selectFrom("app_settings")
                .select("key")
                .where("key", "=", "runtime.denyAllSideEffects")
                .where("value", "=", "0")
                .executeTakeFirst();
              if (!policy)
                throw new AppError(
                  ErrorCode.FORBIDDEN,
                  applicationMessage(
                    "apiMessage.current_runtime_policy_denies_audiobook_d2c943549e"
                  ),
                  403
                );
            };
            await assertCurrentAuthority();
            const grant = await runtime.authorizeDatabaseMutation(
              trx,
              "audiobooks.edition.publication-date.edit"
            );
            await assertCurrentAuthority();
            assertCapability(grant, "DB_MUTATE", "audiobooks.edition.publication-date.edit");
          }
        );
      } catch (error) {
        publicationDateError(error);
      }
    }
  );

  const identityParams = requestSchema_ec29ef3386;
  const identityError = (error: unknown): never => {
    if (
      isAudiobookIdentityContention(error) ||
      (error && typeof error === "object" && "code" in error && error.code === "55P03")
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.audiobook_state_was_busy_refresh_522d3b0ce0"),
        409
      );
    if (error instanceof AudiobookEditionIdentityError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 400
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.CONFLICT,
        error.message,
        error.statusCode,
        error.reason ? { reason: error.reason } : undefined
      );
    if (error instanceof EffectCapabilityError)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.current_runtime_policy_denies_audiobook_a1c390db31"),
        403
      );
    if (error instanceof BookIsbnWriteError)
      throw new AppError(ErrorCode.CONFLICT, error.message, 409);
    throw error;
  };
  const identityAuthorization = (req: FastifyRequest, fence = false) => {
    const actor = requireAdmin(req),
      signed = req.cookies[SESSION_COOKIE];
    const session = signed ? req.unsignCookie(signed) : null,
      token = session?.valid ? session.value : null;
    return async (trx: Db, operation: string) => {
      if (fence) await lockAudioWriteAuthority(trx, actor.id, token);
      const check = async () => {
        const current = token ? await validateSession(trx, token) : null;
        if (!current || current.user.id !== actor.id || current.user.role !== "admin")
          throw new AppError(
            ErrorCode.FORBIDDEN,
            applicationMessage(
              "apiMessage.current_administrator_session_is_unavailable_e481d35e45"
            ),
            403
          );
        if (
          !(await trx
            .selectFrom("app_settings")
            .select("key")
            .where("key", "=", "runtime.denyAllSideEffects")
            .where("value", "=", "0")
            .executeTakeFirst())
        )
          throw new AppError(
            ErrorCode.FORBIDDEN,
            applicationMessage("apiMessage.current_runtime_policy_denies_audiobook_a1c390db31"),
            403
          );
      };
      await check();
      const grant = await runtime.authorizeDatabaseMutation(trx, operation);
      await check();
      assertCapability(grant, "DB_MUTATE", operation);
    };
  };
  const enqueueAudioJob = async (
    req: FastifyRequest,
    type: "audiobooks.import" | "audiobooks.m4b",
    payload: { editionId: string; [key: string]: unknown },
    idempotencyKey: string,
    validate?: (transaction: Db) => Promise<void>
  ): Promise<string> => {
    const authorize = identityAuthorization(req, true);
    try {
      const transaction = db.transaction();
      const registration = await (
        isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
      ).execute(async (trx) => {
        await lockBookIsbnWrite(trx);
        const edition = await trx
          .selectFrom("audiobook_editions")
          .select("identity_id")
          .where("identity_id", "=", payload.editionId)
          .executeTakeFirst();
        if (!edition)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.edition_not_found_c4558e20ea"),
            404
          );
        await lockAudiobookImportParents(trx, payload.editionId);
        await authorize(trx, `${type}.enqueue`);
        await validate?.(trx);
        const queued = await runtime.engine.enqueueInTransaction(trx, type, payload, {
          resourceRef: `audiobook-edition:${payload.editionId}`,
          idempotencyKey,
        });
        await authorize(trx, `${type}.enqueue`);
        await validate?.(trx);
        return queued;
      });
      return registration.id;
    } catch (error) {
      return identityError(error);
    }
  };
  app.get(
    "/audiobooks/:id/quality-policy",
    {
      schema: {
        params: identityParams,
        querystring: getAudiobooksByIdQualityPolicyQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const { profileId } = req.query as { profileId?: string };
      try {
        return await reviewAudiobookQualityAssignment(
          db,
          (req.params as { id: string }).id,
          profileId === "default" ? null : profileId
        );
      } catch (error) {
        identityError(error);
      }
    }
  );
  app.put(
    "/audiobooks/:id/quality-policy",
    {
      schema: {
        params: identityParams,
        querystring: getAudiobooksByIdPublicationDateMetadataQuerySchema,
        body: putAudiobooksByIdQualityPolicyBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authorize = identityAuthorization(req, true);
      try {
        return await saveAudiobookQualityAssignment(
          db,
          (req.params as { id: string }).id,
          req.body as {
            qualityProfileId: string | null;
            expectedRevision: string;
            expectedPolicyRevision: string;
          },
          (trx) => authorize(trx, "audiobooks.edition.quality-policy.edit")
        );
      } catch (error) {
        identityError(error);
      }
    }
  );
  app.get(
    "/audiobooks/:id/desired-assignment",
    {
      schema: {
        params: identityParams,
        querystring: AudiobookDesiredSettingsQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      requireAdmin(req);
      try {
        return await reviewAudiobookDesiredSettings(
          db,
          runtime,
          (req.params as { id: string }).id,
          req.query as AudiobookDesiredSettingsQuery
        );
      } catch (error) {
        identityError(error);
      }
    }
  );
  app.put(
    "/audiobooks/:id/desired-assignment",
    {
      schema: {
        params: identityParams,
        querystring: getAudiobooksByIdPublicationDateMetadataQuerySchema,
        body: AudiobookDesiredSettingsWriteSchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authorize = identityAuthorization(req, true);
      try {
        return await saveAudiobookDesiredSettings(
          db,
          runtime,
          (req.params as { id: string }).id,
          req.body as AudiobookDesiredSettingsWrite,
          (trx) => authorize(trx, "audiobooks.edition.desired-assignment.edit")
        );
      } catch (error) {
        identityError(error);
      }
    }
  );
  app.get(
    "/audiobooks/:id/edition-identity-metadata",
    {
      schema: {
        params: identityParams,
        querystring: getAudiobooksByIdPublicationDateMetadataQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      try {
        return await getAudiobookEditionIdentityMetadata(db, (req.params as { id: string }).id);
      } catch (error) {
        identityError(error);
      }
    }
  );
  app.put(
    "/audiobooks/:id/edition-identity-metadata",
    {
      schema: {
        params: identityParams,
        querystring: getAudiobooksByIdPublicationDateMetadataQuerySchema,
        body: z
          .object({
            expectedRevision: putAudiobooksByIdSubtitleMetadataBodySchema,
            changes: z.unknown().transform((value, ctx) => {
              const parsed = parseAudiobookEditionIdentityChanges(value);
              if (parsed) return parsed;
              ctx.addIssue({
                code: "custom",
                message:
                  "Choose bounded narrator names, a valid language or explicit clear, and abridged, unabridged or unknown.",
              });
              return z.NEVER;
            }),
          })
          .strict(),
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authorize = identityAuthorization(req),
        body = req.body as { expectedRevision: string; changes: unknown };
      try {
        return await saveAudiobookEditionIdentityMetadata(
          db,
          (req.params as { id: string }).id,
          body.expectedRevision,
          body.changes,
          (trx) => authorize(trx, "audiobooks.edition.identity.edit")
        );
      } catch (error) {
        identityError(error);
      }
    }
  );

  const publisherParams = requestSchema_ec29ef3386;
  const mapPublisherError = (error: unknown): never => {
    if (error instanceof AudiobookPublisherError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 400
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.CONFLICT,
        error.message,
        error.statusCode
      );
    if (error instanceof AudiobookFulfillmentConflict)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.audiobook_edition_not_found_bf1689e62a"),
        404
      );
    throw error;
  };
  app.get(
    "/audiobooks/:id/publisher-metadata",
    { schema: { params: publisherParams, tags: ["audiobooks"] } },
    async (req) => {
      try {
        return await getAudiobookPublisherMetadata(db, (req.params as { id: string }).id);
      } catch (error) {
        mapPublisherError(error);
      }
    }
  );
  const publisherValue = z.unknown().transform((value, ctx) => {
    try {
      return validateAudiobookPublisher(value);
    } catch {
      ctx.addIssue({
        code: "custom",
        message:
          "Use a nonblank publisher of at most 300 characters without control characters, or explicitly clear it.",
      });
      return z.NEVER;
    }
  });
  app.put(
    "/audiobooks/:id/publisher-metadata",
    {
      schema: {
        params: publisherParams,
        body: z
          .object({
            expectedRevision: putAudiobooksByIdSubtitleMetadataBodySchema,
            changes: z.object({ publisher: publisherValue }).strict(),
          })
          .strict(),
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { expectedRevision: string; changes: { publisher: string | null } };
      try {
        return await saveAudiobookPublisherMetadata(
          db,
          id,
          body.expectedRevision,
          body.changes.publisher,
          async (trx) => {
            if (
              !(await runtime.authorizeDatabaseMutation(trx, "audiobooks.edition.publisher.edit"))
            )
              throw new AppError(
                ErrorCode.EFFECT_DENIED,
                applicationMessage("apiMessage.current_runtime_policy_denies_audiobook_53763d6b38"),
                403
              );
          }
        );
      } catch (error) {
        mapPublisherError(error);
      }
    }
  );
  const repo = new AudiobookRepository(db);

  app.get("/audiobooks", { schema: { tags: ["audiobooks"] } }, async () => {
    const editions = await db
      .selectFrom("audiobook_editions")
      .innerJoin("works", "works.identity_id", "audiobook_editions.work_identity_id")
      .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
      .select([
        "audiobook_editions.identity_id as id",
        "audiobook_editions.work_identity_id as workId",
        "audiobook_editions.subtitle as subtitle",
        "audiobook_editions.abridged as abridged",
        "audiobook_editions.total_duration_seconds as totalDurationSeconds",
        "works.title as title",
        "authors.name as author",
        "works.series_name as series",
        "audiobook_editions.language as language",
        "audiobook_editions.monitored as monitored",
      ])
      .orderBy("authors.name")
      .orderBy("works.title")
      .orderBy("audiobook_editions.identity_id")
      .execute();
    const [editionSizes, workSizes] = await Promise.all([
      libraryDiskSizes(
        db,
        "audiobookEdition",
        editions.map((e) => e.id)
      ),
      libraryDiskSizes(
        db,
        "audiobookWork",
        editions.map((e) => e.workId)
      ),
    ]);
    const narratorRows = await db
      .selectFrom("audiobook_narrators")
      .select(["edition_identity_id", "name"])
      .orderBy("position")
      .execute();
    const narrators = new Map<string, string[]>();
    for (const row of narratorRows)
      narrators.set(row.edition_identity_id, [
        ...(narrators.get(row.edition_identity_id) ?? []),
        row.name,
      ]);
    const ids = editions.map((edition) => edition.id);
    const [posters, selectedPosters] = await Promise.all([
      artworkPresence(db, ids, "poster"),
      selectedArtworkUrls(db, ids, "poster"),
    ]);
    // OM048: the latest Audiobookshelf publication outcome per edition, from the publish job's
    // own events. Only meaningful when an Audiobookshelf integration is enabled.
    const absEnabled = Boolean(
      await db
        .selectFrom("integrations")
        .select("id")
        .where("kind", "=", "audiobookshelf")
        .where("enabled", "=", 1)
        .executeTakeFirst()
    );
    const publications = new Map<string, { state: "published" | "skipped"; at: string }>();
    if (absEnabled && ids.length > 0) {
      const refs = ids.map((id) => `audiobook-edition:${id}`);
      for (let offset = 0; offset < refs.length; offset += 500) {
        const rows = await db
          .selectFrom("events")
          .select(["resource_ref", "type", "occurred_at"])
          .where("type", "in", ["audiobook.published", "audiobook.publish.skipped"])
          .where("resource_ref", "in", refs.slice(offset, offset + 500))
          .orderBy("occurred_at", "asc")
          .execute();
        for (const row of rows)
          publications.set(row.resource_ref!.slice("audiobook-edition:".length), {
            state: row.type === "audiobook.published" ? "published" : "skipped",
            at: row.occurred_at,
          });
      }
    }
    return {
      audiobookshelf: { enabled: absEnabled },
      editions: editions.map((edition) => ({
        ...edition,
        absPublication: absEnabled ? (publications.get(edition.id) ?? null) : undefined,
        sizeBytes: editionSizes.get(edition.id) ?? null,
        workSizeBytes: workSizes.get(edition.workId) ?? null,
        narrators: narrators.get(edition.id) ?? [],
        posterUrl:
          selectedPosters.get(edition.id) ??
          (posters.has(edition.id) ? `/api/v1/artwork/poster/${edition.id}` : null),
      })),
    };
  });

  app.get(
    "/audiobooks/search",
    {
      schema: {
        querystring: getAudiobooksSearchQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const { q, limit } = req.query as { q: string; limit: number };
      if (!runtime.openLibrary) return { configured: false, provider: "openlibrary", results: [] };
      const provider = runtime.openLibrary;
      const hits = await runtime.metadataGovernor.schedule("openlibrary", "foreground", () =>
        provider.searchWorks(q, limit)
      );
      const results = [];
      for (const h of hits) {
        const editionId = await repo.findEditionByIdentifier(
          namespaceFor("openlibrary-work"),
          h.olid
        );
        results.push({ ...h, coverUrl: searchArtworkUrl(db, h.coverUrl), editionId });
      }
      return { configured: true, provider: "openlibrary", results };
    }
  );

  app.post(
    "/audiobooks",
    {
      schema: {
        body: z.object({
          author: postAudiobooksBodySchema,
          title: postAudiobooksBodySchema,
          series: postAudiobooksBodySchema_275a,
          seriesPosition: postAudiobooksBodySchema_308d,
          firstPublishedYear: postAudiobooksBodySchema_31d4,
          language: z.unknown().refine(validAudiobookIdentityLanguage).optional(),
          abridged: postAudiobooksBodySchema_6bf0,
          narrators: z.unknown().refine(validAudiobookIdentityNarrators).default([]),
          publisher: postAudiobooksBodySchema_275a,
          publicationDate: postAudiobooksBodySchema_275a,
          isbn: postAudiobooksBodySchema_ce17,
          expectedPartCount: z.number().int().positive().max(MAX_AUDIOBOOK_PART_COUNT).optional(),
          totalDurationSeconds: postAudiobooksBodySchema_4bec,
          identifiers: postAudiobooksBodySchema_d49b,
        }),
        tags: ["audiobooks"],
      },
    },
    async (req, reply) => {
      const authorize = identityAuthorization(req);
      const b = req.body as {
        author: string;
        title: string;
        series?: string;
        seriesPosition?: number;
        firstPublishedYear?: number;
        language?: string | null;
        abridged?: boolean | null;
        narrators: string[];
        publisher?: string;
        publicationDate?: string;
        isbn?: string;
        expectedPartCount?: number;
        totalDurationSeconds?: number;
        identifiers?: AudiobookIdentifier[];
      };
      const requestedIsbn = b.isbn === undefined ? undefined : canonicalBookIsbn(b.isbn);
      if (b.isbn !== undefined && !requestedIsbn)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.use_a_valid_isbn_or_7a40d2daf7"),
          400
        );
      let result;
      try {
        result = await db.transaction().execute(async (trx) => {
          await lockBookIsbnWrite(trx);
          await authorize(trx, "audiobooks.add");
          const addRepo = new AudiobookRepository(trx);
          const authorId = await addRepo.findOrCreateAuthor({ name: b.author });
          const workId = await addRepo.findOrCreateWork(authorId, {
            title: b.title,
            seriesName: b.series ?? null,
            seriesPosition: b.seriesPosition ?? null,
            firstPublishedYear: b.firstPublishedYear ?? null,
          });
          const finish = async (editionId: string, duplicate: boolean) => {
            const before = await getAudiobookEditionIdentityMetadata(trx, editionId);
            const assertRequested = async () => {
              if (
                (await addRepo.findDuplicateEdition({
                  workIdentityId: workId,
                  narrators: b.narrators,
                  language: b.language ?? null,
                  abridged: b.abridged ?? null,
                })) !== editionId
              )
                throw new AudiobookEditionIdentityError(
                  "Edition identity changed while adding; refresh and review."
                );
            };
            await assertRequested();
            await authorize(trx, "audiobooks.add");
            if (
              (await getAudiobookEditionIdentityMetadata(trx, editionId)).revision !==
              before.revision
            )
              throw new AudiobookEditionIdentityError(
                "Edition identity or parent changed while adding; refresh and review."
              );
            await assertRequested();
            return { editionId, workId, authorId, duplicate };
          };
          const dup = await addRepo.findDuplicateEdition({
            workIdentityId: workId,
            narrators: b.narrators,
            language: b.language ?? null,
            abridged: b.abridged ?? null,
          });
          if (dup) {
            if (b.isbn !== undefined) {
              const existing = await addRepo.getEditionRow(dup);
              if (!existing || canonicalBookIsbn(existing.isbn) !== requestedIsbn)
                throw new BookIsbnAdmissionError(
                  "The requested ISBN differs from the existing Audiobook Edition; review it instead of adopting a duplicate."
                );
              await withBookIsbnAdmission(
                trx,
                {
                  owner: { kind: "audiobook-edition", id: dup },
                  isbn: b.isbn,
                  operation: "update",
                  expectedIsbn: existing.isbn,
                },
                async () => undefined
              );
            }
            return finish(dup, true);
          }
          const editionId = await addRepo.createEdition({
            workIdentityId: workId,
            language: b.language ?? null,
            abridged: b.abridged ?? null,
            publisher: b.publisher ?? null,
            publicationDate: b.publicationDate ?? null,
            isbn: b.isbn ?? null,
            narrators: b.narrators,
            expectedPartCount: b.expectedPartCount ?? null,
            totalDurationSeconds: b.totalDurationSeconds ?? null,
            ...(b.identifiers ? { identifiers: b.identifiers } : {}),
          });
          return finish(editionId, false);
        });
      } catch (error) {
        if (error instanceof BookIsbnAdmissionError || error instanceof BookIsbnWriteError) {
          const status = error instanceof BookIsbnAdmissionError ? error.statusCode : 409;
          throw new AppError(
            status === 400 ? ErrorCode.VALIDATION_FAILED : ErrorCode.CONFLICT,
            error.message,
            status
          );
        }
        if (isAudiobookIdentityContention(error))
          identityError(
            new AudiobookEditionIdentityError(
              "Edition identity admission was busy; refresh and review before retrying."
            )
          );
        if (
          error instanceof AudiobookEditionIdentityError ||
          error instanceof EffectCapabilityError
        )
          identityError(error);
        if (error instanceof AudiobookAuthorConflictError)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        throw error;
      }
      reply.code(result.duplicate ? 200 : 201);
      return result;
    }
  );

  app.get(
    "/audiobooks/:id",
    { schema: { params: getAudiobooksByIdParamsSchema, tags: ["audiobooks"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      const edition = await repo.getEdition(id);
      if (!edition)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.edition_not_found_c4558e20ea"),
          404
        );
      const [posters, selectedPosters, bookEdition] = await Promise.all([
        artworkPresence(db, [id], "poster"),
        selectedArtworkUrls(db, [id], "poster"),
        // SN106: the same work in the book library (one bounded row)
        db.selectFrom("book_editions").select("id").where("work_identity_id", "=", edition.workIdentityId).where("kind", "!=", "audiobook").limit(1).executeTakeFirst(),
      ]);
      return {
        edition: {
          ...edition,
          posterUrl:
            selectedPosters.get(id) ?? (posters.has(id) ? `/api/v1/artwork/poster/${id}` : null),
        },
        monitoring: await editionMonitoring(db, id),
        alsoAsBook: bookEdition ? { workId: edition.workIdentityId } : null,
        versions: await audiobookVersions(db, edition.workIdentityId),
      } satisfies AudiobookDetailResponse;
    }
  );

  app.put(
    "/audiobooks/:id/monitoring",
    {
      schema: {
        params: putAudiobooksByIdMonitoringParamsSchema,
        body: putAudiobooksByIdMonitoringBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { expectedMonitored, monitored } = req.body as {
        expectedMonitored: boolean;
        monitored: boolean;
      };
      return db.transaction().execute(async (trx) => {
        // First statement is the guarded write: SQLite acquires its writer before any snapshot
        // read, while PostgreSQL rechecks this predicate after a competing row writer commits.
        // Existing jobs and all representation/file/ownership rows remain untouched.
        const changed = await trx
          .updateTable("audiobook_editions")
          .set({
            monitored: monitored ? 1 : 0,
            ...(expectedMonitored !== monitored ? { updated_at: nowIso() } : {}),
          })
          .where("identity_id", "=", id)
          .where("monitored", "=", expectedMonitored ? 1 : 0)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("works")
                .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
                .select("works.identity_id")
                .whereRef("works.identity_id", "=", "audiobook_editions.work_identity_id")
                .where("works.monitored", "in", [0, 1])
                .where("authors.monitored", "in", [0, 1])
            )
          )
          .executeTakeFirst();
        if (Number(changed.numUpdatedRows) !== 1) {
          if (!(await new AudiobookRepository(trx).getEditionRow(id)))
            throw new AppError(
              ErrorCode.NOT_FOUND,
              applicationMessage("apiMessage.edition_not_found_c4558e20ea"),
              404
            );
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.audiobook_monitoring_changed_or_its_831b24b5cb"),
            409
          );
        }
        if (
          expectedMonitored !== monitored &&
          (await hasLegacyPendingAudiobookImport(trx, { kind: "edition", identityId: id }))
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.recover_retained_legacy_audiobook_imports_df211daf74"),
            409,
            { reason: "legacy-audiobook-import-pending" }
          );
        const monitoring = await editionMonitoring(trx, id);
        if (!monitoring)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.audiobook_parent_monitoring_is_unavailable_190cbff6f6"),
            409
          );
        return { monitoring };
      });
    }
  );

  app.get(
    "/audiobooks/:id/representations",
    { schema: { params: getAudiobooksByIdParamsSchema, tags: ["audiobooks"] } },
    async (
      req
    ): Promise<{ representations: SharedRepresentationState[]; sizeBytes: number | null }> => {
      const scope = await currentVideoComparisonScope(req, db);
      const { id } = req.params as { id: string };
      // One snapshot keeps polled rows and their deduplicated Edition total coherent.
      const read = async (trx: Db) => {
        const representations = await audiobookRepresentationStates(trx, id);
        const sizes = await libraryDiskSizes(trx, "audiobookEdition", [id]);
        return { representations, sizeBytes: sizes.get(id) ?? null };
      };
      const snapshot = db.isTransaction
        ? await read(db)
        : await (isPostgresDb(db) ? db.transaction().setIsolationLevel("repeatable read") : db.transaction()).execute(read);
      const facts = await audiobookAudioFacts(db, id, snapshot.representations, () => runtime.workbench.roots());
      if ((await currentVideoComparisonScope(req, db)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed.", 403);
      return {
        ...snapshot,
        representations: snapshot.representations.map((representation) => ({
          ...representation,
          detail: { ...representation.detail, audioFacts: facts.get(representation.key) },
        })),
      };
    }
  );

  app.post(
    "/audiobooks/:id/import",
    {
      schema: {
        params: getAudiobooksByIdParamsSchema,
        body: z.object({
          sourceFiles: z
            .array(postAudiobooksByIdImportBodySchema)
            .min(1)
            .max(MAX_AUDIOBOOK_PART_COUNT),
          quality: postAudiobooksBodySchema_275a,
          description: postAudiobooksBodySchema_275a,
          asin: postAudiobooksBodySchema_275a,
        }),
        tags: ["audiobooks"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const b = req.body as {
        sourceFiles: string[];
        quality?: string;
        description?: string;
        asin?: string;
      };
      if (!(await repo.getEditionRow(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.edition_not_found_c4558e20ea"),
          404
        );
      const requestRevision = createHash("sha256")
        .update(
          JSON.stringify({
            sourceFiles: b.sourceFiles,
            quality: b.quality ?? null,
            description: b.description ?? null,
            asin: b.asin ?? null,
          })
        )
        .digest("hex");
      const jobId = await enqueueAudioJob(
        req,
        "audiobooks.import",
        { editionId: id, ...b },
        `ab-import:v2:${id}:${requestRevision}`
      );
      reply.code(202);
      return { queued: true, editionId: id, jobId };
    }
  );

  app.get(
    "/audiobooks/:id/import-fulfillments",
    {
      schema: { params: putAudiobooksByIdMonitoringParamsSchema, tags: ["audiobooks"] },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      return runtime.audiobookImports.list(id);
    }
  );

  app.post(
    "/audiobooks/:id/import-fulfillments/:planId/recover",
    {
      schema: {
        params: postAudiobooksByIdImportFulfillmentsByPlanIdRecoverParamsSchema,
        body: getAudiobooksByIdPublicationDateMetadataQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const signed = req.cookies[SESSION_COOKIE];
      const session = signed ? req.unsignCookie(signed) : null;
      const token = session?.valid ? session.value : null;
      const { id, planId } = req.params as { id: string; planId: string };
      try {
        return await runtime.audiobookImports.recover(planId, id, async (transaction) => {
          const currentDb = transaction ?? db;
          const assertSession = async () => {
            const current = token ? await validateSession(currentDb, token) : null;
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
          const grant = await runtime.audiobookImports.authorizeMetadata(transaction);
          await assertSession();
          return grant;
        });
      } catch (error) {
        if (error instanceof AudiobookChapterConflict)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409, error.details);
        if (error instanceof AudiobookFulfillmentConflict)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        if (error instanceof EffectCapabilityError)
          throw new AppError(
            ErrorCode.FORBIDDEN,
            applicationMessage("apiMessage.runtime_does_not_permit_metadata_3dc4a04853"),
            403
          );
        throw error;
      }
    }
  );

  app.get(
    "/audiobooks/:id/chapters",
    { schema: { params: getAudiobooksByIdParamsSchema, tags: ["audiobooks"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      try {
        return await getAudiobookChapterMetadata(db, id);
      } catch (error) {
        if (error instanceof AudiobookChapterMetadataError)
          throw new AppError(
            error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
            error.message,
            error.statusCode
          );
        throw error;
      }
    }
  );

  app.put(
    "/audiobooks/:id/chapters",
    {
      schema: {
        params: getAudiobooksByIdParamsSchema,
        body: putAudiobooksByIdChaptersBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { chapters, expectedRevision } = req.body as {
        expectedRevision?: string;
        chapters: {
          idx: number;
          title: string;
          startSeconds: number;
          endSeconds?: number | null;
        }[];
      };
      try {
        await requireAudiobookMetadata(runtime.audiobookImports.authorizeMetadata);
        return await db.transaction().execute(async (trx) => {
          await lockAudiobookEdition(trx, id);
          await requireAudiobookMetadata(runtime.audiobookImports.authorizeMetadata, trx);
          const chapterRepo = new AudiobookRepository(trx);
          if (
            expectedRevision !== undefined &&
            (await getAudiobookChapterMetadata(trx, id)).revision !== expectedRevision
          )
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.the_chapter_timeline_changed_after_ca2bbc39fa"),
              409
            );
          const edition = await chapterRepo.getEditionRow(id);
          if (!edition)
            throw new AppError(
              ErrorCode.NOT_FOUND,
              applicationMessage("apiMessage.edition_not_found_c4558e20ea"),
              404
            );
          const issues = validateChapters(chapters, edition.total_duration_seconds);
          if (issues.length > 0)
            throw new AppError(
              ErrorCode.VALIDATION_FAILED,
              applicationMessage("apiMessage.invalid_chapters_7ddfda4d2b", {
                apiValue0: `${issues.map((i) => `${i.idx}:${i.problem}`).join(", ")}`,
              }),
              400
            );
          const current = await chapterRepo.getChapters(id);
          const merged = applyChapterEvidence(current, chapters, "manual", {
            provenance: "api:manual",
          });
          await assertAudiobookChapterMetadataWritable(trx, id);
          await chapterRepo.setChapters(id, merged.result as ChapterRecord[]);
          const written = await getAudiobookChapterMetadata(trx, id);
          await requireAudiobookMetadata(runtime.audiobookImports.authorizeMetadata, trx);
          await assertAudiobookChapterMetadataWritable(trx, id);
          const finalSnapshot = await getAudiobookChapterMetadata(trx, id);
          const finalIssues = validateChapters(
            finalSnapshot.chapters,
            finalSnapshot.totalDurationSeconds
          );
          if (finalIssues.length > 0)
            throw new AppError(
              ErrorCode.VALIDATION_FAILED,
              applicationMessage("apiMessage.invalid_chapters_7ddfda4d2b", {
                apiValue0: `${finalIssues.map((i) => `${i.idx}:${i.problem}`).join(", ")}`,
              }),
              400
            );
          if (finalSnapshot.revision !== written.revision)
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.chapter_evidence_changed_while_saving_e55f53dc30"),
              409
            );
          return { ...finalSnapshot, locked: true };
        });
      } catch (error) {
        if (error instanceof AudiobookChapterMetadataError)
          throw new AppError(
            error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
            error.message,
            error.statusCode
          );
        if (error instanceof AudiobookFulfillmentConflict)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.edition_not_found_c4558e20ea"),
            404
          );
        if (error instanceof EffectCapabilityError)
          throw new AppError(
            ErrorCode.FORBIDDEN,
            applicationMessage("apiMessage.runtime_does_not_permit_chapter_83f6a28351"),
            403
          );
        throw error;
      }
    }
  );

  const desiredGeneration = new AudiobookDesiredGenerationService(db, runtime);
  const generationParams = requestSchema_96101dbec7;
  const generationAuthority = (req: FastifyRequest) => {
    const actor = requireAdmin(req);
    const signed = req.cookies[SESSION_COOKIE];
    const unsigned = signed ? req.unsignCookie(signed) : null;
    const token = unsigned?.valid ? unsigned.value : null;
    const identity = {
      userId: actor.id,
      role: actor.role,
      expiresAt: req.sessionExpiresAt,
      mfaRequired: req.sessionMfaRequired,
      mfaVerifiedAt: req.sessionMfaVerifiedAt,
    };
    const fingerprint = (current: typeof identity) =>
      createHash("sha256")
        .update(JSON.stringify({ token, ...current }))
        .digest("hex");
    const sessionFingerprint = fingerprint(identity);
    const read = async (transaction: Db = db) => {
      const current = token ? await validateSession(transaction, token) : null;
      if (
        !current ||
        current.user.id !== actor.id ||
        current.user.role !== "admin" ||
        fingerprint({
          userId: current.user.id,
          role: current.user.role,
          expiresAt: current.expiresAt,
          mfaRequired: current.mfaRequired,
          mfaVerifiedAt: current.mfaVerifiedAt,
        }) !== sessionFingerprint
      )
        throw new AppError(
          ErrorCode.FORBIDDEN,
          applicationMessage("apiMessage.current_administrator_session_changed_review_0d6234a66d"),
          403
        );
      const policy = new MfaPolicyService(transaction);
      if (policy.applies(await policy.get(), current.user.role) && !current.mfaRequired)
        throw new AppError(
          ErrorCode.FORBIDDEN,
          applicationMessage("apiMessage.multi_factor_enrollment_is_required_df29e3cb02"),
          403
        );
    };
    return { actor: { userId: actor.id, sessionFingerprint }, read };
  };
  app.get(
    "/audiobooks/:id/desired-reconfiguration",
    {
      schema: {
        params: identityParams,
        querystring: AudiobookDesiredSettingsQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authority = generationAuthority(req);
      try {
        await authority.read();
        const result = await reviewAudiobookDesiredReconfiguration(
          db,
          runtime,
          (req.params as { id: string }).id,
          req.query as Partial<AudiobookDesiredAssignmentValues>
        );
        await authority.read();
        return result;
      } catch (error) {
        return identityError(error);
      }
    }
  );
  app.put(
    "/audiobooks/:id/desired-reconfiguration",
    {
      schema: {
        params: identityParams,
        querystring: putAudiobooksByIdDesiredReconfigurationQuerySchema,
        body: AudiobookDesiredReconfigurationWriteSchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authority = generationAuthority(req),
        authorize = identityAuthorization(req, true);
      try {
        return await saveAudiobookDesiredReconfiguration(
          db,
          runtime,
          (req.params as { id: string }).id,
          req.body,
          authority.actor.userId,
          async (trx) => {
            await authority.read(trx);
            await authorize(trx, "audiobooks.desired-reconfiguration.edit");
            await authority.read(trx);
          }
        );
      } catch (error) {
        return identityError(error);
      }
    }
  );
  app.get(
    "/audiobooks/:id/representations/:repId/m4b-review",
    {
      schema: {
        params: generationParams,
        querystring: AudiobookDesiredGenerationQuerySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authority = generationAuthority(req);
      const { id, repId } = req.params as { id: string; repId: string };
      try {
        return await desiredGeneration.review(
          {
            editionId: id,
            representationId: repId,
            ...AudiobookDesiredGenerationQuerySchema.parse(req.query),
          },
          authority.actor,
          authority.read
        );
      } catch (error) {
        return identityError(error);
      }
    }
  );
  app.post(
    "/audiobooks/:id/representations/:repId/desired-m4b",
    {
      schema: {
        params: generationParams,
        querystring: putAudiobooksByIdDesiredReconfigurationQuerySchema,
        body: AudiobookDesiredGenerationConfirmSchema,
        tags: ["audiobooks"],
      },
    },
    async (req, reply) => {
      const authority = generationAuthority(req);
      const authorize = identityAuthorization(req, true);
      const { id, repId } = req.params as { id: string; repId: string };
      const confirm = AudiobookDesiredGenerationConfirmSchema.parse(req.body);
      try {
        const result = await desiredGeneration.enqueue(
          { editionId: id, representationId: repId, bitrate: confirm.bitrate },
          authority.actor,
          confirm,
          authority.read,
          async (trx) => {
            await authority.read(trx);
            await authorize(trx, "audiobooks.desired-generation.enqueue");
            await authority.read(trx);
          }
        );
        reply.code(202);
        return result;
      } catch (error) {
        return identityError(error);
      }
    }
  );
  app.post(
    "/audiobooks/:id/representations/:repId/m4b",
    {
      schema: {
        params: postAudiobooksByIdRepresentationsByRepIdM4bParamsSchema,
        body: postAudiobooksByIdRepresentationsByRepIdM4bBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id, repId } = req.params as { id: string; repId: string };
      const b = (req.body ?? {}) as { recycleSources?: boolean; bitrate?: string };
      const jobId = await enqueueAudioJob(
        req,
        "audiobooks.m4b",
        { editionId: id, representationId: repId, ...b },
        `ab-m4b:${repId}`,
        async (trx) => {
          if ((await readAudiobookDesiredAssignment(trx, id)).source === "desired")
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.stored_audio_wishes_require_a_4e5f0c10e1"),
              409
            );
          let query = trx
            .selectFrom("audiobook_representations")
            .select("id")
            .where("id", "=", repId)
            .where("edition_identity_id", "=", id);
          if (isPostgresDb(trx)) query = query.forShare().noWait();
          if (!(await query.executeTakeFirst()))
            throw new AppError(
              ErrorCode.NOT_FOUND,
              applicationMessage("apiMessage.representation_not_found_for_this_69ef18482d"),
              404
            );
        }
      );
      reply.code(202);
      return { queued: true, jobId };
    }
  );

  app.post(
    "/audiobooks/:id/publish",
    {
      schema: {
        params: getAudiobooksByIdParamsSchema,
        body: postAudiobooksByIdPublishBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const b = req.body as { integrationId: string; representationId?: string };
      const integration = await db
        .selectFrom("integrations")
        .select(["kind", "enabled"])
        .where("id", "=", b.integrationId)
        .executeTakeFirst();
      if (
        !integration ||
        integration.kind !== "audiobookshelf" ||
        Number(integration.enabled) !== 1
      ) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.choose_an_enabled_audiobookshelf_integration_8c45f55f4b"),
          400
        );
      }
      const edition = await repo.getEdition(id);
      if (!edition)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.edition_not_found_c4558e20ea"),
          404
        );
      const rep = b.representationId
        ? edition.representations.find((r) => r.id === b.representationId)
        : edition.representations.find((r) => r.status === "filled");
      if (!rep || rep.status !== "filled")
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.no_completed_representation_to_publish_2344f6cc8e"),
          400
        );
      const part = rep.parts.find((p) => p.fileAssetId);
      if (!part?.fileAssetId)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.representation_has_no_placed_file_a3b1685339"),
          400
        );
      const asset = await db
        .selectFrom("file_assets")
        .select(["path"])
        .where("id", "=", part.fileAssetId)
        .executeTakeFirst();
      if (!asset)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.file_asset_missing_79089bfc2a"),
          400
        );
      const bookFolder = path.dirname(asset.path);
      const jobId = await runtime.engine.enqueue(
        "audiobooks.publish",
        { editionId: id, integrationId: b.integrationId, folder: bookFolder },
        { idempotencyKey: `ab-publish:${id}:${rep.id}:${b.integrationId}` }
      );
      reply.code(202);
      return { queued: true, folder: bookFolder, jobId };
    }
  );

  // ---- ledger #286: representation search, upgrade detection, reviewed retirement -------------
  const wishParams = requestSchema_7dfad0fa2e;
  const repParams = requestSchema_a02d6bff1c;
  const wishError = (error: unknown): never => {
    if (error instanceof EffectCapabilityError)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.current_runtime_policy_denies_audiobook_b2faddf4f2"),
        403
      );
    return identityError(error);
  };
  const wishAuthority = (req: FastifyRequest, operation: string) => {
    const authorize = identityAuthorization(req);
    return (trx: Db) => authorize(trx, operation);
  };
  app.get(
    "/audiobooks/:id/representation-plan",
    { schema: { params: identityParams, tags: ["audiobooks"] } },
    async (req) => audiobookRepresentationPlan(db, (req.params as { id: string }).id)
  );
  app.post(
    "/audiobooks/:id/representation-wishes",
    {
      schema: {
        params: identityParams,
        body: postAudiobooksByIdRepresentationWishesBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req, reply) => {
      const authorize = wishAuthority(req, "audiobooks.representation-wish.create");
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { purpose: "alternative" | "upgrade"; audioTarget?: unknown };
      try {
        const wish = await createAudiobookRepresentationWish(db, {
          editionId: id,
          purpose: body.purpose,
          ...(body.audioTarget !== undefined ? { audioTarget: body.audioTarget } : {}),
          createdBy: actor.id,
          authorize,
        });
        await runtime.events.append("audiobook-edition.representation.wish_created", {
          correlationId: req.id,
          resourceRef: `audiobook-edition:${id}`,
          payload: { wishId: wish.id, purpose: wish.purpose, label: wish.label },
        });
        reply.code(201);
        return wish;
      } catch (error) {
        return wishError(error);
      }
    }
  );
  app.post(
    "/audiobooks/:id/representation-wishes/:wishId/cancel",
    { schema: { params: wishParams, tags: ["audiobooks"] } },
    async (req) => {
      const authorize = wishAuthority(req, "audiobooks.representation-wish.cancel");
      const { id, wishId } = req.params as { id: string; wishId: string };
      try {
        await cancelAudiobookRepresentationWish(db, { editionId: id, wishId, authorize });
        return { cancelled: true };
      } catch (error) {
        return wishError(error);
      }
    }
  );
  app.post(
    "/audiobooks/:id/representation-wishes/:wishId/search",
    { schema: { params: wishParams, tags: ["audiobooks"] } },
    async (req) => {
      const authorize = wishAuthority(req, "audiobooks.representation-wish.search");
      const { id, wishId } = req.params as { id: string; wishId: string };
      try {
        await db.transaction().execute(authorize);
        const open = await readOpenAudiobookRepresentationWish(db, id);
        if (!open || open.id !== wishId)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.this_wish_is_no_longer_1d24ab7588"),
            409
          );
        await requireAudiobookMetadata(runtime.audiobookImports.authorizeMetadata);
        await runtime.prepareIndexers();
        const result = await runtime.orchestrator.acquireAudiobook(`audiobook-edition:${id}`, {
          manual: true,
          trigger: "interactive",
          correlationId: req.id,
          authorize: async (trx) => {
            await authorize(trx);
            await requireAudiobookMetadata(runtime.audiobookImports.authorizeMetadata, trx);
          },
        });
        return {
          grabbed: result.grabbed,
          grabId: result.grabId,
          winnerTitle: result.winnerTitle,
          reason: result.reason,
        };
      } catch (error) {
        return wishError(error);
      }
    }
  );
  app.post(
    "/audiobooks/upgrade-detection",
    {
      schema: {
        body: postAudiobooksUpgradeDetectionBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authorize = wishAuthority(req, "audiobooks.upgrade-detection.run");
      const body = (req.body ?? {}) as { after?: string | null; limit?: number };
      try {
        return await detectAudiobookUpgrades(db, {
          authorize,
          afterEditionId: body.after ?? null,
          ...(body.limit ? { limit: body.limit } : {}),
        });
      } catch (error) {
        return wishError(error);
      }
    }
  );
  app.get(
    "/audiobooks/:id/representations/:repId/retirement-review",
    { schema: { params: repParams, tags: ["audiobooks"] } },
    async (req) => {
      requireAdmin(req);
      const { id, repId } = req.params as { id: string; repId: string };
      return reviewAudiobookRepresentationRetirement(db, runtime.commands, id, repId);
    }
  );
  app.post(
    "/audiobooks/:id/representations/:repId/retirement",
    {
      schema: {
        params: repParams,
        body: postAudiobooksByIdRepresentationsByRepIdRetirementBodySchema,
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const authorize = wishAuthority(req, "audiobooks.representation.retire");
      const actor = requireAdmin(req);
      const { id, repId } = req.params as { id: string; repId: string };
      const { expectedRevision } = req.body as { expectedRevision: string };
      try {
        await db.transaction().execute(authorize);
        return await retireAudiobookRepresentationReviewed(
          db,
          runtime.commands,
          {
            editionId: id,
            representationId: repId,
            expectedRevision,
            createdBy: actor.id,
            authorize: async (connection) => {
              if (connection.isTransaction) await authorize(connection);
              else await connection.transaction().execute(authorize);
            },
          },
          req.id
        );
      } catch (error) {
        return wishError(error);
      }
    }
  );
}
