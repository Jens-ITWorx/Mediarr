import { createHash } from "node:crypto";
import { SESSION_COOKIE } from "../services/sessions.js";
import { delugeRejectionReviewSchema, performAttentionAction, performLegacyAttentionMetadataAction, reviewDelugeRejection } from "../services/attentionActions.js";
import { AppError, ErrorCode, observeReleasePreviewQuerySchema, observeReleasePreviewResponseSchema, attentionPageSchema, attentionActionReceiptSchema, qualityProfileImpactResponseSchema } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postOperationsChangesPlanRepresentationBodySchema,
  postOperationsUndoBodySchema,
  postOperationsChangesPlanNamingBodySchema,
  postOperationsChangesApplyBodySchema,
  postOperationsAttentionByIdSnoozeBodySchema,
  putOperationsObserveBodySchema,
  getOperationsAttentionQuerySchema,
  postOperationsChangesPlanProfileBodySchema,
  getOperationsUndoQuerySchema,
  postOperationsAttentionByIdActionBodySchema,
  postOperationsAttentionByIdResolveParamsSchema,
  postOperationsChangesPlanRootBodySchema,
  getOperationsAnalyticsQuerySchema,
} from "@mediarr/contracts/requests/operations";
import { nowIso, type Db, type RuntimeMode } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { requireAdmin } from "../plugins/auth.js";
import {
  ADULT_ROOT_ID,
  adultEnabled,
  privacyScope,
  freshPrivacyScope,
} from "../services/adultScope.js";
import { MigrationTakeoverService } from "../services/migrationTakeover.js";
import { heldBackSince } from "../services/heldBackActions.js";
import { observeReleasePreview } from "../services/observeReleasePreview.js";
import { planNamingChange } from "../services/namingChangeImpact.js";
import { operationalAnalytics } from "../services/operationalAnalytics.js";
import { readQualityProfileImpact } from "../services/profileChangeImpact.js";
import { planRepresentationChange } from "../services/representationChangeImpact.js";
import type { Runtime } from "../services/runtime.js";
import { OperatorUndoService } from "../services/undo.js";
import {
  assertUndoSelectionVisible,
  recyclePrivacyScope,
  undoSelectionVisible,
} from "../services/recyclePrivacy.js";

/**
 * Unified Operations Layer API (M35/R1): global runtime modes (with pre-confirm impact), the
 * deduplicated Attention Inbox, Health Coach, Change Planner, and a bounded unified undo/recovery
 * surface that composes existing reversible mechanisms.
 */
const MODES = ["normal", "paused", "maintenance", "safe", "drain"] as const;

/** Read-only session/role/privacy fence; no activity writes or database capability is minted. */
async function currentProfileImpactScope(req:FastifyRequest,db:Db){
  const actor=requireAdmin(req),signed=req.cookies[SESSION_COOKIE],unsigned=signed?req.unsignCookie(signed):null,token=unsigned?.valid?unsigned.value:null;
  const session=token?await db.selectFrom("sessions").innerJoin("users","users.id","sessions.user_id").select(["users.id","users.role","users.disabled_at","sessions.expires_at"]).where("sessions.token_hash","=",createHash("sha256").update(token).digest("hex")).executeTakeFirst():null;
  if(!session || session.id!==actor.id || session.role!=="admin" || session.disabled_at!==null || session.expires_at<=nowIso())throw new AppError(ErrorCode.FORBIDDEN,"Current administrator session is unavailable",403);
  return JSON.stringify([actor.id,session.role,(await freshPrivacyScope(req,db)).adult]);
}
export function registerOperationsRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const undo = new OperatorUndoService(db, async (id) => {
    if (!runtime.recycleBin.restore)
      throw new Error("recycle restore is unavailable in this runtime");
    await runtime.recycleBin.restore(id);
  });
  const adultRoot = () =>
    runtime.workbench.roots().find((root) => root.id === ADULT_ROOT_ID)?.path ?? null;
  const currentAccess = async (actorId: string) => {
    const actor = await db
      .selectFrom("users")
      .select(["role", "disabled_at"])
      .where("id", "=", actorId)
      .executeTakeFirst();
    if (!actor || actor.role !== "admin" || actor.disabled_at)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.admin_access_required_812fc83710"),
        403
      );
    const permission = await db
      .selectFrom("user_permissions")
      .select("permission")
      .where("user_id", "=", actorId)
      .where("permission", "=", "adult")
      .executeTakeFirst();
    return !!permission && (await adultEnabled(db));
  };

  // ---- runtime mode ----
  app.get("/operations/mode", { schema: { tags: ["operations"] } }, async () => ({
    semantics: await runtime.mode.semantics(),
  }));

  /** Impact preview BEFORE confirming a mode change. */
  app.get(
    "/operations/mode/preview",
    { schema: { querystring: z.object({ mode: z.enum(MODES) }), tags: ["operations"] } },
    async (req) => {
      const { mode } = req.query as { mode: RuntimeMode };
      return { mode, impact: runtime.mode.describe(mode) };
    }
  );

  app.put(
    "/operations/mode",
    { schema: { body: z.object({ mode: z.enum(MODES) }), tags: ["operations"] } },
    async (req) => {
      requireAdmin(req);
      const { mode } = req.body as { mode: RuntimeMode };
      const change = await undo.setRuntimeMode(mode, req.id);
      return { semantics: await runtime.mode.semantics(), change };
    }
  );

  // ---- SHADOW_OBSERVE (Phase C–E): the binding Observe-only profile (≥ DENY_ALL). Admin-gated; the
  // route is DENY_ALL-exempt (effectGuard EXEMPT_EXACT) so the operator can always ENTER/LEAVE it.
  /** Read-only acquisition analytics over a window (master TODO 361). */
  app.get(
    "/operations/analytics",
    {
      schema: {
        querystring: getOperationsAnalyticsQuerySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return operationalAnalytics(
        db,
        (req.query as { days: number }).days,
        new Date(),
        await privacyScope(req, db)
      );
    }
  );

  app.get("/operations/observe", { schema: { tags: ["operations"] } }, async () => ({
    ...(await runtime.mode.observeStatus()),
    takeoverMode: (await new MigrationTakeoverService(db).state()).mode,
  }));

  /**
   * SN112: what Mediarr starts doing once Observe is off — held-back actions, queued and scheduled
   * jobs, wanted searches that are due and downloads waiting for import. Admin-only and read-only
   * (Mediarr's own tables; the Hunt part is the existing simulation). Advice, never a gate.
   */
  app.get(
    "/operations/observe/release-preview",
    {
      schema: {
        querystring: observeReleasePreviewQuerySchema,
        response: { 200: observeReleasePreviewResponseSchema },
        tags: ["operations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { since } = req.query as { since?: string };
      return observeReleasePreview(db, runtime.hunt, {
        since: heldBackSince(since),
        hidePrivate: !(await privacyScope(req, db)).adult,
      });
    }
  );

  app.put(
    "/operations/observe",
    { schema: { body: putOperationsObserveBodySchema, tags: ["operations"] } },
    async (req) => {
      requireAdmin(req);
      const { enabled } = req.body as { enabled: boolean };
      const takeover = new MigrationTakeoverService(db);
      const state = await takeover.state();
      if (state.version > 0) {
        if (enabled) {
          await takeover.rollback(state.version, req.id);
          return { profile: "SHADOW_OBSERVE", ...(await runtime.mode.observeStatus()) };
        }
        if (state.mode !== "full")
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.observe_is_governed_by_migration_774f049f66"),
            409
          );
        return { profile: "SHADOW_OBSERVE", ...(await runtime.mode.observeStatus()) };
      }
      const status = await runtime.mode.setObserve(enabled);
      return { profile: "SHADOW_OBSERVE", ...status };
    }
  );

  // ---- unified undo / recovery ----
  app.get(
    "/operations/undo",
    {
      schema: {
        querystring: getOperationsUndoQuerySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { limit } = req.query as { limit: number };
      const items = await undo.list(limit);
      const allowed = await currentAccess(actor.id);
      const visible = await Promise.all(
        items.map((item) => undoSelectionVisible(db, item, adultRoot(), allowed))
      );
      return { items: items.filter((_, index) => visible[index]) };
    }
  );

  // Deliberately NOT DENY_ALL-exempt: config/file recovery is a real side effect. Under Observe the
  // global route guard returns 503 before this handler; recycle restore is additionally broker-gated.
  app.post(
    "/operations/undo",
    {
      schema: {
        body: postOperationsUndoBodySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { items } = req.body as {
        items: { kind: "config-change" | "recycle-item"; id: string }[];
      };
      const assertVisible = async (selection: {
        kind: "config-change" | "recycle-item";
        id: string;
      }) => assertUndoSelectionVisible(db, selection, adultRoot(), await currentAccess(actor.id));
      for (const item of items) await assertVisible(item);
      const scopedUndo = new OperatorUndoService(db, async (id) => {
        if (!runtime.recycleBin.restoreFenced)
          throw new Error("Recycle restore requires a current authorization fence");
        await assertVisible({ kind: "recycle-item", id });
        // Seal legacy private classification before async restore work/configuration can change it.
        if ((await recyclePrivacyScope(db, id, adultRoot())) === "adult")
          await db.transaction().execute((trx) => registerPrivacyCorrelation(trx, id, "adult"));
        await runtime.recycleBin.restoreFenced(id, () =>
          assertVisible({ kind: "recycle-item", id })
        );
      });
      const results = await scopedUndo.undo(items, req.id);
      return {
        results,
        succeeded: results.filter((result) => result.ok).length,
        failed: results.filter((result) => !result.ok).length,
      };
    }
  );

  // ---- attention inbox ----
  app.get(
    "/operations/attention",
    {
      schema: {
        querystring: getOperationsAttentionQuerySchema,
        response:{200:attentionPageSchema},
        tags: ["operations"],
      },
    },
    async (req) => {
      const scope=await freshPrivacyScope(req,db);
      const result=await runtime.attention.page(req.query,scope);
      if(scope.adult && !(await freshPrivacyScope(req,db)).adult)return runtime.attention.page(req.query,{adult:false});
      return result;
    }
  );

  app.post(
    "/operations/attention/:id/resolve",
    { schema: { params: postOperationsAttentionByIdResolveParamsSchema, tags: ["operations"] } },
    async (req) => {
      await performLegacyAttentionMetadataAction(db,runtime,req,(req.params as {id:string}).id,"resolve",req.body);
      return {ok:true as const};
    }
  );

  app.post(
    "/operations/attention/:id/snooze",
    {
      schema: {
        params: postOperationsAttentionByIdResolveParamsSchema,
        body: postOperationsAttentionByIdSnoozeBodySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      await performLegacyAttentionMetadataAction(db,runtime,req,(req.params as {id:string}).id,"snooze",req.body);
      return {ok:true as const};
    }
  );

  app.post(
    "/operations/attention/:id/resolve-deluge-rejection",
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: delugeRejectionReviewSchema,
        response: { 200: attentionActionReceiptSchema },
        tags: ["operations"],
      },
    },
    async (req) => reviewDelugeRejection(db, runtime, req, (req.params as { id: string }).id, req.body)
  );

  /** Invoke an incident action — must route to EXISTING functionality (never a hidden one-off repair). */
  app.post(
    "/operations/attention/:id/action",
    {
      schema: {
        params: postOperationsAttentionByIdResolveParamsSchema,
        body: postOperationsAttentionByIdActionBodySchema,
        response:{200:attentionActionReceiptSchema},
        tags: ["operations"],
      },
    },
    async (req) => {
      return performAttentionAction(db,runtime,req,(req.params as {id:string}).id,req.body);
    }
  );

  // ---- health coach ----
  app.get("/operations/health", { schema: { tags: ["operations"] } }, async (req) => {
    requireAdmin(req);
    return { diagnoses: await runtime.healthCoach.diagnose() };
  });
  app.post("/operations/health/sweep", { schema: { tags: ["operations"] } }, async (req, reply) => {
    requireAdmin(req);
    const jobId = await runtime.engine.enqueue("operations.sweep", {});
    reply.code(202);
    return { queued: true, jobId };
  });

  // ---- change planner ----
  app.post(
    "/operations/changes/plan-root",
    {
      schema: {
        body: postOperationsChangesPlanRootBodySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return {
        impact: await runtime.changePlanner.planRootChange(
          req.body as { domain: string; oldRoot: string; newRoot: string }
        ),
      };
    }
  );

  app.post("/operations/changes/plan-profile",{schema:{body:postOperationsChangesPlanProfileBodySchema,response:{200:qualityProfileImpactResponseSchema},tags:["operations"]}},async(req,reply)=>{
    const controller=new AbortController(),abort=()=>controller.abort(new Error("Profile impact read disconnected")),close=()=>{if(!reply.raw.writableEnded)abort();};
    req.raw.once("aborted",abort);reply.raw.once("close",close);if(req.raw.aborted || reply.raw.destroyed)abort();
    try{
      const scope=await currentProfileImpactScope(req,db),input=postOperationsChangesPlanProfileBodySchema.parse(req.body);
      return await readQualityProfileImpact(db,{profileId:input.profileId,draft:input.draft,...(input.expectedUpdatedAt!==undefined?{expectedUpdatedAt:input.expectedUpdatedAt}:{})},{signal:controller.signal,assertCurrent:async()=>{if(await currentProfileImpactScope(req,db)!==scope)throw new AppError(ErrorCode.FORBIDDEN,"Current profile impact scope changed",403);}});
    }finally{req.raw.off("aborted",abort);reply.raw.off("close",close);}
  });
  app.post(
    "/operations/changes/plan-representation",
    {
      schema: {
        body: postOperationsChangesPlanRepresentationBodySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return { impact: await planRepresentationChange(db, req.body as never) };
    }
  );

  app.post(
    "/operations/changes/plan-naming",
    {
      schema: {
        body: postOperationsChangesPlanNamingBodySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return {
        impact: await planNamingChange(
          db,
          runtime,
          (req.body as { templates: Record<string, string> }).templates
        ),
      };
    }
  );

  app.get("/operations/changes", { schema: { tags: ["operations"] } }, async (req) => {
    requireAdmin(req);
    return { changes: await runtime.changePlanner.history() };
  });

  app.post(
    "/operations/changes/apply",
    {
      schema: {
        body: postOperationsChangesApplyBodySchema,
        tags: ["operations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const b = req.body as {
        area: string;
        before: unknown;
        after: unknown;
        reason?: string;
        rollback?: unknown;
      };
      return runtime.changePlanner.recordChange({ ...b, actor: req.id, status: "applied" });
    }
  );
}
