import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import { requireAdmin } from "./auth.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";

interface Claim {
  actor: string;
  key: string;
  scope: string;
  body?: unknown;
}
interface Receipt {
  scope_hash: string;
  request_hash: string;
  state: string;
  status_code: number | null;
  response_json: string | null;
}
const mutates = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => [key, canonical(item)])
        )
      : value;

/** Cache only explicit noncredential product responses. Unknown/new routes keep a receipt only. */
function replayable(path: string, body: unknown): boolean {
  if (
    !/^\/api\/v1\/(?:movies|series|comics\/series|books\/works|workbench\/plans)(?:\/|$)/.test(path)
  )
    return false;
  const inspect = (value: unknown, depth: number): boolean => {
    if (depth > 30) return false;
    if (Array.isArray(value)) return value.every((item) => inspect(item, depth + 1));
    if (!value || typeof value !== "object") return true;
    return Object.entries(value).every(
      ([key, item]) =>
        !/password|secret|token|credential|authorization|api.?key/i.test(key) &&
        inspect(item, depth + 1)
    );
  };
  return inspect(body, 0) && Buffer.byteLength(JSON.stringify(body ?? null)) <= 65_536;
}

/** Route authorization/effect preHandlers always run BEFORE the claim/replay handler. */
export function registerBrowserMutationReceipts(app: FastifyInstance, db: Db): void {
  const claims = new WeakMap<FastifyRequest, Claim>();
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (!methods.some((method) => mutates.has(method)) || !route.url.startsWith("/api/v1/")) return;
    // This bounded read accepts draft credentials and can be repeated after any response.
    if (route.url === "/api/v1/integrations/media-server/preview") return;
    const original = route.preHandler;
    route.preHandler = [
      ...(Array.isArray(original) ? original : original ? [original] : []),
      async (req, reply) => {
        if (!mutates.has(req.method)) return;
        const key = req.headers["idempotency-key"];
        if (key === undefined || !req.sessionUser) return;
        if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(key))
          throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid idempotency key", 400);
        // These explicitly cacheable product mutation surfaces are admin-only even when
        // their existing authorization call lives inside the handler rather than preHandler.
        if (
          /^\/api\/v1\/(?:movies|series|comics\/series|books\/works|workbench\/plans)(?:\/|$)/.test(
            req.url.split("?")[0]!
          )
        )
          requireAdmin(req);
        const scope = await currentVideoComparisonScope(req, db);
        const actor = req.sessionUser.id;
        const fingerprint = hash(
          JSON.stringify([req.method, req.url, canonical(req.body ?? null)])
        );
        const inserted = await sql<{
          request_key: string;
        }>`insert into browser_mutation_receipts (actor_id,request_key,scope_hash,request_hash,state,created_at) values (${actor},${key},${scope.key},${fingerprint},'pending',${nowIso()}) on conflict (actor_id,request_key) do nothing returning request_key`.execute(
          db
        );
        if (inserted.rows.length) {
          claims.set(req, { actor, key, scope: scope.key });
          return;
        }
        const receipt = (
          await sql<Receipt>`select scope_hash,request_hash,state,status_code,response_json from browser_mutation_receipts where actor_id=${actor} and request_key=${key}`.execute(
            db
          )
        ).rows[0];
        if (!receipt || receipt.scope_hash !== scope.key || receipt.request_hash !== fingerprint)
          throw new AppError(
            ErrorCode.CONFLICT,
            "This request key belongs to another operation or permission context",
            409,
            { reason: "IDEMPOTENCY_CONFLICT" }
          );
        if (
          receipt.state === "completed" &&
          receipt.response_json !== null &&
          receipt.status_code !== null
        ) {
          const fresh = await currentVideoComparisonScope(req, db);
          if (fresh.key !== scope.key)
            throw new AppError(
              ErrorCode.FORBIDDEN,
              "The operation permission context changed",
              403
            );
          reply.header("x-mediarr-request-state", "replayed");
          return reply.code(receipt.status_code).send(JSON.parse(receipt.response_json) as unknown);
        }
        reply.header("x-mediarr-request-state", receipt.state);
        throw new AppError(
          ErrorCode.CONFLICT,
          receipt.state === "completed"
            ? "This operation already completed. Refresh its current state before continuing."
            : "This operation was already issued. Its outcome must be checked before another attempt.",
          409,
          {
            reason:
              receipt.state === "completed"
                ? "REQUEST_ALREADY_COMPLETED"
                : "REQUEST_OUTCOME_UNKNOWN",
            originalStatus: receipt.status_code,
          }
        );
      },
    ];
  });
  app.addHook("preSerialization", async (req, _reply, body) => {
    const claim = claims.get(req);
    if (claim && replayable(req.url.split("?")[0]!, body)) claim.body = body;
    return body;
  });
  app.addHook("onSend", async (req, reply, payload) => {
    const claim = claims.get(req);
    if (claim) {
      // Failed/aborted/oversized/opaque results never authorize a second execution.
      const success = reply.statusCode >= 200 && reply.statusCode < 300;
      try {
        await sql`update browser_mutation_receipts set state=${success ? "completed" : "uncertain"},status_code=${reply.statusCode},response_json=${success && claim.body !== undefined ? JSON.stringify(claim.body) : null},completed_at=${nowIso()} where actor_id=${claim.actor} and request_key=${claim.key} and state='pending'`.execute(
          db
        );
      } catch {
        claims.delete(req);
        req.log.warn(
          { correlationId: req.id },
          "Mutation completion receipt unavailable; outcome requires reconciliation"
        );
        reply.header("x-mediarr-request-state", "uncertain");
        reply.removeHeader("content-encoding");
        reply.removeHeader("content-length");
        reply.code(409).type("application/json; charset=utf-8");
        return JSON.stringify({
          code: ErrorCode.CONFLICT,
          message:
            "The operation outcome could not be confirmed. Check its current state before continuing.",
          correlationId: req.id,
          details: { reason: "REQUEST_OUTCOME_UNKNOWN" },
        });
      }
      reply.header("x-mediarr-request-state", success ? "completed" : "uncertain");
    } else if (req.headers["idempotency-key"] && !reply.hasHeader("x-mediarr-request-state"))
      reply.header("x-mediarr-request-state", "not-claimed");
    return payload;
  });
}
