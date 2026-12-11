import { createHash } from "node:crypto";
import { beginConfigRestorePoint } from "../services/configRestorePoints.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postPolicyProfilesByIdArchiveParamsSchema,
  postPolicyProfilesByIdArchiveBodySchema,
  profileArchiveReceiptSchema,
} from "@mediarr/contracts/requests/profileArchive";
import type { Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { lockCustomFormats } from "@mediarr/release-engine";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";

export const PROFILE_ARCHIVE_PREFIX = "policy.profile.archived:";

/** Organization only: existing assignments, acquisition and historical references retain the row. */
export function registerProfileArchiveRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.post(
    "/policy/profiles/:id/archive",
    {
      schema: {
        tags: ["studio"],
        params: postPolicyProfilesByIdArchiveParamsSchema,
        body: postPolicyProfilesByIdArchiveBodySchema,
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { archived: boolean; expectedUpdatedAt: string; operationId?: string };
      const authorize = currentAdminDatabaseWrite(req, runtime, "policy.profile.archive");
      const requestDigest = createHash("sha256").update(JSON.stringify({ id, archived: body.archived, expectedUpdatedAt: body.expectedUpdatedAt })).digest("hex");
      const grant = await runtime.mutationGuard.authorize("policy.profile.archive", "mutate");
      if (!grant.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 403);
      const result = await db.transaction().execute(async (trx) => {
        await lockCustomFormats(trx);
        await authorize(trx);
        const receiptRef = `quality-profile:${id}`;
        const receiptCorrelation = `profile-archive:${id}:${body.operationId}`;
        const conflict = () => new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.profile_changed_reload_before_archiving_62f0585c57"), 409);
        if (body.operationId) {
          const previous = await trx.selectFrom("events").select("payload").where("type", "=", "policy.profile.archive.applied")
            .where("resource_ref", "=", receiptRef).where("correlation_id", "=", receiptCorrelation).limit(2).execute();
          if (previous.length) {
            try {
              const recorded = JSON.parse(previous[0]!.payload ?? "null") as { actorUserId?: unknown; requestDigest?: unknown; receipt?: unknown };
              const receipt = profileArchiveReceiptSchema.parse(recorded.receipt);
              if (previous.length !== 1 || recorded.actorUserId !== actor.id || recorded.requestDigest !== requestDigest || receipt.id !== id || receipt.operationId !== body.operationId || receipt.archived !== body.archived || receipt.reviewedUpdatedAt !== body.expectedUpdatedAt) throw conflict();
              await authorize(trx);
              return { profile: receipt, event: null };
            } catch (error) {
              if (error instanceof AppError) throw error;
              throw conflict();
            }
          }
        }
        const finish = async (profile: { id: string; archivedAt: string | null; updatedAt: string }, event: Awaited<ReturnType<EventLog["append"]>> | null) => {
          await authorize(trx);
          if (!body.operationId) return { profile, event };
          const receipt = profileArchiveReceiptSchema.parse({ ...profile, operationId: body.operationId, archived: body.archived, reviewedUpdatedAt: body.expectedUpdatedAt });
          await new EventLog(trx).append("policy.profile.archive.applied", { resourceRef: receiptRef, correlationId: receiptCorrelation, payload: { actorUserId: actor.id, requestDigest, receipt } });
          return { profile: receipt, event };
        };
        const profile = await trx
          .selectFrom("quality_profiles")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirst();
        if (!profile)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.profile_not_found_999930725d"),
            404
          );
        if (profile.updated_at !== body.expectedUpdatedAt)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.profile_changed_reload_before_archiving_62f0585c57"),
            409
          );
        const first = await trx
          .selectFrom("quality_profiles")
          .select("created_at")
          .orderBy("created_at")
          .executeTakeFirstOrThrow();
        if (body.archived && profile.created_at === first.created_at)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.the_default_quality_profile_cannot_82519c2b0f"),
            409
          );
        const key = `${PROFILE_ARCHIVE_PREFIX}${id}`;
        const existing = await trx
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", key)
          .executeTakeFirst();
        if (body.archived === Boolean(existing))
          return finish({ id, archivedAt: existing?.value ?? null, updatedAt: profile.updated_at }, null);
        const previous = Date.parse(profile.updated_at);
        if (!Number.isFinite(previous))
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.profile_revision_is_invalid_repair_a0e77ccf91"),
            409
          );
        const updatedAt = new Date(Math.max(Date.now(), previous + 1)).toISOString();
        const finishPoint = await beginConfigRestorePoint(trx, { operation: "policy.profile.archive", selection: [{ table: "quality_profiles", ids: [id] }, { table: "app_settings", ids: [key] }] });
        if (body.archived) {
          await trx
            .insertInto("app_settings")
            .values({ key, value: updatedAt, updated_at: updatedAt })
            .execute();
        } else {
          await trx.deleteFrom("app_settings").where("key", "=", key).execute();
        }
        const changed = await trx
          .updateTable("quality_profiles")
          .set({ updated_at: updatedAt })
          .where("id", "=", id)
          .where("updated_at", "=", body.expectedUpdatedAt)
          .executeTakeFirst();
        if (Number(changed.numUpdatedRows) !== 1)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.profile_changed_reload_before_archiving_62f0585c57"),
            409
          );
        await finishPoint();
        const result = { id, archivedAt: body.archived ? updatedAt : null, updatedAt };
        const event = await new EventLog(trx).append(
          body.archived ? "policy.profile.archived" : "policy.profile.restored",
          {
            payload: { ...result, actorUserId: actor.id },
            correlationId: req.id,
          }
        );
        return finish(result, event);
      });
      if (result.event) {
        try {
          runtime.events.live.emit("event", result.event);
        } catch {
          /* Best-effort SSE cannot undo a committed change. */
        }
      }
      return result.profile;
    }
  );
}
