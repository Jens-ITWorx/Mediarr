import type { PushCandidate } from "@mediarr/acquisition";
import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  candidateSchema,
  getReleasePushEventsQuerySchema,
} from "@mediarr/contracts/requests/releasePush";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  RELEASE_PUSH_HMAC_ALGORITHM,
  RELEASE_PUSH_IDEMPOTENCY_HEADER,
  RELEASE_PUSH_SIGNATURE_HEADER,
  RELEASE_PUSH_TIMESTAMP_HEADER,
  verifyReleasePushHmac,
} from "../services/releasePushHmac.js";
import type { Runtime } from "../services/runtime.js";
import { validateToken } from "../services/tokens.js";

/**
 * Release Push API (M32). Scoped-token ingress for external tools (autobrr). A push is EVIDENCE, not a
 * trusted download instruction: it flows through the same validate → identify → decision → policy path
 * and is fully audited with an explainable accept/reject reason. Idempotency-keyed for replay
 * protection; a dry-run performs no acquisition. Optional HMAC is defense-in-depth alongside the token.
 */

type WireCandidate = z.infer<typeof candidateSchema>;

const HITS = new Map<string, number[]>();
function rateLimited(key: string, limit = 60, windowMs = 60_000): boolean {
  const now = Date.now();
  const arr = (HITS.get(key) ?? []).filter((t) => now - t < windowMs);
  arr.push(now);
  HITS.set(key, arr);
  return arr.length > limit;
}

export function registerReleasePushRoutes(
  root: FastifyInstance,
  v1: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: AppConfig
): void {
  const bearer = (req: { headers: Record<string, unknown> }): string => {
    const h = String(req.headers["authorization"] ?? "");
    if (h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
    return String(req.headers["x-api-key"] ?? "");
  };
  const hmac = config.releasePushHmac ?? {
    mode: "off" as const,
    secret: null,
    maxSkewSeconds: 300,
  };

  const header = (req: { headers: Record<string, unknown> }, name: string): string | undefined => {
    const value = req.headers[name];
    if (Array.isArray(value)) return value[0] ? String(value[0]) : undefined;
    return value === undefined ? undefined : String(value);
  };

  const requireHmac = (
    req: { headers: Record<string, unknown>; body: unknown },
    idempotencyKey: string | null
  ): void => {
    if (hmac.mode !== "required") return;
    if (
      !hmac.secret ||
      !verifyReleasePushHmac({
        secret: hmac.secret,
        timestamp: header(req, RELEASE_PUSH_TIMESTAMP_HEADER),
        idempotencyKey: idempotencyKey ?? undefined,
        signature: header(req, RELEASE_PUSH_SIGNATURE_HEADER),
        body: req.body,
        maxSkewSeconds: hmac.maxSkewSeconds,
      })
    ) {
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.valid_release_push_hmac_authentication_5d0ca83200"),
        401
      );
    }
  };

  const normalizedCandidate = (body: WireCandidate): PushCandidate => ({
    source: body.source ?? "release-push",
    title: body.title,
    ...(body.downloadUrl !== undefined ? { downloadUrl: body.downloadUrl } : {}),
    ...(body.magnetUrl !== undefined ? { magnetUrl: body.magnetUrl } : {}),
    ...(body.infohash !== undefined ? { infohash: body.infohash } : {}),
    ...(body.guid !== undefined ? { guid: body.guid } : {}),
    ...(body.sizeBytes !== undefined ? { sizeBytes: body.sizeBytes } : {}),
    ...(body.indexer !== undefined ? { indexer: body.indexer } : {}),
  });

  root.post(
    "/release-push",
    { schema: { body: candidateSchema, tags: ["release-push"] }, bodyLimit: 64 * 1024 },
    async (req, reply) => {
      const token = await validateToken(db, bearer(req), "release-push", req.ip);
      if (!token)
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.a_valid_release_push_scoped_549754f9c6"),
          401
        );
      const idempotencyKey = header(req, RELEASE_PUSH_IDEMPOTENCY_HEADER) ?? null;
      requireHmac(req, idempotencyKey);
      if (rateLimited(`push:${token.id}`))
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.release_push_rate_limit_exceeded_620343dc3a"),
          429
        );
      const result = await runtime.releasePush.ingest(
        normalizedCandidate(req.body as WireCandidate),
        { tokenId: token.id, ...(idempotencyKey ? { idempotencyKey } : {}), correlationId: req.id }
      );
      reply.code(result.accepted ? 202 : 200);
      return result;
    }
  );

  root.post(
    "/release-push/test",
    { schema: { body: candidateSchema, tags: ["release-push"] }, bodyLimit: 64 * 1024 },
    async (req) => {
      const token = await validateToken(db, bearer(req), "release-push", req.ip);
      if (!token)
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.a_valid_release_push_scoped_549754f9c6"),
          401
        );
      const idempotencyKey = header(req, RELEASE_PUSH_IDEMPOTENCY_HEADER) ?? null;
      requireHmac(req, idempotencyKey);
      return runtime.releasePush.ingest(normalizedCandidate(req.body as WireCandidate), {
        tokenId: token.id,
        dryRun: true,
        correlationId: req.id,
      });
    }
  );

  v1.get("/release-push/security", { schema: { tags: ["release-push"] } }, async (req) => {
    requireAdmin(req);
    return {
      hmac: {
        mode: hmac.mode,
        configured: hmac.secret !== null,
        algorithm: RELEASE_PUSH_HMAC_ALGORITHM,
        signatureHeader: RELEASE_PUSH_SIGNATURE_HEADER,
        timestampHeader: RELEASE_PUSH_TIMESTAMP_HEADER,
        idempotencyHeader: RELEASE_PUSH_IDEMPOTENCY_HEADER,
        maxSkewSeconds: hmac.maxSkewSeconds,
        canonicalization: "recursive sorted-key JSON; array order preserved",
        signingMessage: "<timestamp>.<idempotency-key>.<canonical-json-body>",
      },
    };
  });

  v1.get(
    "/release-push/events",
    { schema: { querystring: getReleasePushEventsQuerySchema, tags: ["release-push"] } },
    async (req) => {
      requireAdmin(req);
      const { limit } = req.query as { limit: number };
      const rows = await db
        .selectFrom("release_push_events")
        .select([
          "id",
          "source",
          "received_at",
          "candidate_key",
          "validation",
          "identity_result",
          "accepted",
          "reason",
          "acquisition_result",
          "dry_run",
          "token_id",
          "correlation_id",
        ])
        .orderBy("received_at", "desc")
        .limit(limit)
        .execute();
      return { events: rows };
    }
  );

  v1.get("/feeds/cursors", { schema: { tags: ["release-push"] } }, async (req) => {
    requireAdmin(req);
    return {
      cursors: await db
        .selectFrom("feed_cursors")
        .selectAll()
        .orderBy("updated_at", "desc")
        .execute(),
    };
  });
}
