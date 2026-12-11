import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { hideAdultRef, privacyScope } from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";

/**
 * SN099: "Ask the administrator" on a button the role does not allow. A request is a record plus one
 * Attention item for the administrator, who allows or refuses that one action. A decision is a record
 * only: nothing runs and no role or permission changes automatically. The requester sees the outcome.
 */
export const PERMISSION_REQUEST_ACTIONS = ["downloads.controls", "downloads.first", "downloads.pause", "library.search"] as const;
const REF = /^[a-z][a-z-]{0,31}:[A-Za-z0-9-]{1,64}$/;

const requestBody = z.object({
  action: z.enum(PERMISSION_REQUEST_ACTIONS),
  label: z.string().trim().min(1).max(200),
  resourceRef: z.string().regex(REF).nullable().optional(),
});
const decisionBody = z.object({ decision: z.enum(["approve", "deny"]) });
const idParams = z.object({ id: z.string().uuid() });

/** The Attention fingerprint of one request (resolved once it is decided). */
export function permissionRequestFingerprint(id: string): string {
  return `permission-request:${id}`;
}

export function registerPermissionRequestRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const denied = () =>
    new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"), 503);

  /** A signed-in member asks for one action; a repeat of a pending request returns that request. */
  app.post("/permission-requests", { schema: { body: requestBody, tags: ["account"] } }, async (req, reply) => {
    const user = req.sessionUser;
    if (!user)
      throw new AppError(ErrorCode.UNAUTHENTICATED, applicationMessage("apiMessage.authentication_required_0fcfb12dfa"), 401);
    // an administrator never needs to ask
    if (user.role === "admin")
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 409);
    const body = req.body as z.infer<typeof requestBody>;
    const resourceRef = body.resourceRef ?? null;
    const outcome = await db.transaction().execute(async (trx) => {
      if (!(await runtime.authorizeDatabaseMutation(trx, "permission-request.create"))) throw denied();
      let pending = trx
        .selectFrom("permission_requests")
        .select(["id"])
        .where("requester_user_id", "=", user.id)
        .where("action", "=", body.action)
        .where("status", "=", "pending");
      pending = resourceRef === null ? pending.where("resource_ref", "is", null) : pending.where("resource_ref", "=", resourceRef);
      const existing = await pending.executeTakeFirst();
      if (existing) return { id: existing.id, created: false };
      const id = randomUUID();
      await trx
        .insertInto("permission_requests")
        .values({
          id,
          requester_user_id: user.id,
          action: body.action,
          resource_ref: resourceRef,
          label: body.label,
          status: "pending",
          decided_by: null,
          decided_at: null,
          created_at: nowIso(),
        })
        .execute();
      return { id, created: true };
    });
    if (outcome.created) {
      await runtime.attention.raise({
        fingerprint: permissionRequestFingerprint(outcome.id),
        kind: "permission-request",
        severity: "info",
        title: `${user.username} asks permission: ${body.label}`,
        detail: `Action: ${body.action}`,
        source: "permission-requests",
        resourceRef,
        actions: ["open:/downloads#permission-requests"],
        explanation: {
          what: "A household member asked for one action their role does not allow.",
          why: "The button was blocked for their role, and they used Ask the administrator instead.",
          impact: "Nothing happens until you decide; the member waits for your answer.",
          dataSafety: "No action ran and no permission changed. Allowing records your answer only.",
          attempted: "Mediarr recorded the request and told the member it is waiting for you.",
          recommended: "Open the request, then allow it (and carry it out yourself) or refuse it.",
        },
      });
    }
    reply.code(outcome.created ? 201 : 200);
    return { id: outcome.id, status: "pending" as const };
  });

  /** The member's own requests (newest first), so the button can show the answer. */
  app.get("/permission-requests/mine", { schema: { tags: ["account"] } }, async (req) => {
    const user = req.sessionUser;
    if (!user)
      throw new AppError(ErrorCode.UNAUTHENTICATED, applicationMessage("apiMessage.authentication_required_0fcfb12dfa"), 401);
    const rows = await db
      .selectFrom("permission_requests")
      .select(["id", "action", "resource_ref", "label", "status", "decided_at", "created_at"])
      .where("requester_user_id", "=", user.id)
      .orderBy("created_at", "desc")
      .limit(50)
      .execute();
    return { requests: rows.map(project) };
  });

  /** The administrator's list: pending first, then recent decisions; privacy-scoped. */
  app.get("/permission-requests", { schema: { tags: ["account"] } }, async (req) => {
    requireAdmin(req);
    const scope = await privacyScope(req, db);
    let query = db
      .selectFrom("permission_requests")
      .leftJoin("users", "users.id", "permission_requests.requester_user_id")
      .select([
        "permission_requests.id as id",
        "permission_requests.action as action",
        "permission_requests.resource_ref as resource_ref",
        "permission_requests.label as label",
        "permission_requests.status as status",
        "permission_requests.decided_at as decided_at",
        "permission_requests.created_at as created_at",
        "users.username as requester",
      ]);
    if (!scope.adult) query = query.where(hideAdultRef("permission_requests.resource_ref"));
    const rows = await query.orderBy("permission_requests.created_at", "desc").limit(100).execute();
    const projected = rows.map((row) => ({ ...project(row), requester: row.requester ?? null }));
    return { requests: [...projected.filter((r) => r.status === "pending"), ...projected.filter((r) => r.status !== "pending")] };
  });

  /** Allow or refuse one pending request. A record only; the Attention item is resolved. */
  app.post(
    "/permission-requests/:id/decision",
    { schema: { params: idParams, body: decisionBody, tags: ["account"] } },
    async (req) => {
      const admin = requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      const { decision } = req.body as z.infer<typeof decisionBody>;
      const scope = await privacyScope(req, db);
      const status = decision === "approve" ? "approved" : "denied";
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "permission-request.decide"))) throw denied();
        let lookup = trx.selectFrom("permission_requests").select(["id", "status"]).where("id", "=", id);
        if (!scope.adult) lookup = lookup.where(hideAdultRef("permission_requests.resource_ref"));
        const row = await lookup.executeTakeFirst();
        if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
        if (row.status !== "pending")
          throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 409);
        await trx
          .updateTable("permission_requests")
          .set({ status, decided_by: admin.id, decided_at: nowIso() })
          .where("id", "=", id)
          .where("status", "=", "pending")
          .execute();
      });
      await runtime.attention.recover(permissionRequestFingerprint(id));
      return { id, status };
    }
  );
}

function project(row: {
  id: string;
  action: string;
  resource_ref: string | null;
  label: string;
  status: string;
  decided_at: string | null;
  created_at: string;
}) {
  return {
    id: row.id,
    action: row.action,
    resourceRef: row.resource_ref,
    label: row.label,
    status: row.status as "pending" | "approved" | "denied",
    decidedAt: row.decided_at,
    createdAt: row.created_at,
  };
}
