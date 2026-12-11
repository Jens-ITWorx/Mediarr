import type { FastifyInstance } from "fastify";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { AppError, ErrorCode, type ApiError } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { successMessage, type SuccessMessageKey } from "@mediarr/contracts/success-messages";
import { QualityProfileReferenceError } from "@mediarr/database";
import {
  PolicyWriteConflict,
  VideoRootOverrideError,
  SeriesSlotMonitoringError,
  EpisodeOrderNeedsReviewError,
  type SeriesSlotMonitoringReasonCode,
} from "@mediarr/domain";
import { VideoRootPolicyRefusal } from "../services/videoRootPolicyError.js";
import { videoRootPolicyMessage } from "../services/videoRootPolicyPresentation.js";

const seriesMonitorMessages = {
  "owner-unavailable": "successMessage.seriesMonitoring.ownerUnavailable",
  "slot-unavailable": "successMessage.seriesMonitoring.slotUnavailable",
  "revision-changed": "successMessage.seriesMonitoring.revisionChanged",
  "revision-exhausted": "successMessage.seriesMonitoring.revisionExhausted",
} as const satisfies Record<SeriesSlotMonitoringReasonCode, SuccessMessageKey>;

/**
 * One error convention for the whole API: every failure is the ApiError envelope with a stable
 * code and the request's correlation id. Unexpected errors never leak internals to the client;
 * full detail goes to the structured log under the same correlation id.
 */
export function registerErrorHandling(
  app: FastifyInstance,
  options: { spaFallback: boolean }
): void {
  app.setErrorHandler((err, req, reply) => {
    const correlationId = req.id;
    if (err instanceof EpisodeOrderNeedsReviewError) {
      return reply.status(409).send({ code: ErrorCode.CONFLICT, message: err.message,
        correlationId, details: { reasons: err.reasons } } satisfies ApiError);
    }

    if (err instanceof VideoRootOverrideError || err instanceof VideoRootPolicyRefusal) {
      const reasonCode =
        err instanceof VideoRootPolicyRefusal ? err.rootPolicyReasonCode : err.message;
      const body: ApiError = {
        code: ErrorCode.CONFLICT,
        ...(videoRootPolicyMessage(reasonCode) ?? { message: err.message }),
        correlationId,
        details: { reasonCode },
      };
      reply.status(409).send(body);
      return;
    }

    if (err instanceof SeriesSlotMonitoringError) {
      const body: ApiError = {
        code: ErrorCode.CONFLICT,
        message: err.message,
        displayMessage: successMessage(seriesMonitorMessages[err.reasonCode]).displayMessage!,
        correlationId,
        details: { reasonCode: err.reasonCode },
      };
      reply.status(409).send(body);
      return;
    }

    if (err instanceof QualityProfileReferenceError || err instanceof PolicyWriteConflict) {
      const body: ApiError = { code: ErrorCode.CONFLICT, message: err.message, correlationId };
      reply.status(409).send(body);
      return;
    }

    if (err instanceof AppError) {
      const body: ApiError = {
        code: err.code,
        message: err.message,
        correlationId,
        ...(err.details ? { details: err.details } : {}),
        ...(err.displayMessage ? { displayMessage: err.displayMessage } : {}),
      };
      reply.status(err.statusCode).send(body);
      return;
    }

    if (hasZodFastifySchemaValidationErrors(err)) {
      const body: ApiError = {
        code: ErrorCode.VALIDATION_FAILED,
        ...applicationMessage("apiMessage.requestValidationFailed"),
        correlationId,
        details: {
          issues: err.validation.map((v) => ({
            path: v.instancePath,
            message: v.message,
          })),
        },
      };
      reply.status(400).send(body);
      return;
    }

    if ((err as { statusCode?: number }).statusCode === 413) {
      const body: ApiError = {
        code: ErrorCode.VALIDATION_FAILED,
        ...applicationMessage("apiMessage.requestBodyTooLarge"),
        correlationId,
      };
      reply.status(413).send(body);
      return;
    }

    // D13: Fastify's own client errors (malformed JSON, 415 unsupported media type, empty JSON
    // body, ...) carry a 4xx statusCode — they are the caller's fault, never a 500 + error log.
    // Only Fastify-originated errors qualify (FST_* codes, or the body parser's SyntaxError) — an
    // arbitrary internal error that happens to carry an upstream 4xx `statusCode` stays a 500.
    const clientStatus = (err as { statusCode?: unknown }).statusCode;
    const fastifyCode = (err as { code?: unknown }).code;
    const fastifyOriginated =
      (typeof fastifyCode === "string" && fastifyCode.startsWith("FST_")) ||
      err instanceof SyntaxError;
    if (
      fastifyOriginated &&
      typeof clientStatus === "number" &&
      clientStatus >= 400 &&
      clientStatus <= 499
    ) {
      const code =
        clientStatus === 401
          ? ErrorCode.UNAUTHENTICATED
          : clientStatus === 403
            ? ErrorCode.FORBIDDEN
            : clientStatus === 404
              ? ErrorCode.NOT_FOUND
              : clientStatus === 429
                ? ErrorCode.RATE_LIMITED
                : ErrorCode.VALIDATION_FAILED;
      const body: ApiError = {
        code,
        ...(err instanceof SyntaxError
          ? applicationMessage("apiMessage.invalidJson")
          : { message: String((err as Error).message) }),
        correlationId,
      };
      reply.status(clientStatus).send(body);
      return;
    }

    req.log.error({ err }, "unhandled error");
    const body: ApiError = {
      code: ErrorCode.INTERNAL,
      ...applicationMessage("apiMessage.internalError"),
      correlationId,
    };
    reply.status(500).send(body);
  });

  app.setNotFoundHandler((req, reply) => {
    // SPA fallback: when the built web app is being served, unknown non-API GETs render the
    // app shell; API routes always get the JSON envelope.
    // Built assets are never answered with the shell: a stale tab asking for a chunk the new build
    // no longer has must get a real 404 (the router then reloads once), not HTML under a .js URL
    // that the service worker or the module loader would treat as the asset (audit W10).
    const isAssetPath = req.url.startsWith("/assets/");
    if (
      options.spaFallback &&
      req.method === "GET" &&
      !req.url.startsWith("/api/") &&
      !isAssetPath
    ) {
      return reply.sendFile("index.html");
    }
    const body: ApiError = {
      code: ErrorCode.NOT_FOUND,
      ...applicationMessage("apiMessage.routeNotFound", {
        apiValue0: req.method,
        apiValue1: req.url,
      }),
      correlationId: req.id,
    };
    reply.status(404).send(body);
  });
}
