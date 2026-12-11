import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { isAdultRef, privacyScope } from "../services/adultScope.js";
import { endAcquisitionHold, listHeldAcquisitions } from "../services/acquisitionHolds.js";
import type { Runtime } from "../services/runtime.js";

const REFUSAL: Record<string, { status: number; message: string }> = {
  not_found: { status: 404, message: "This waiting grab no longer exists" },
  not_pending: { status: 409, message: "This grab is no longer waiting; it is being handled or already finished" },
  already_ended: { status: 409, message: "The hold was already ended; the grab runs on the next sweep" },
  not_a_delay: { status: 409, message: "Only a delay-profile hold can be ended; this item waits for a retry or indexer budget" },
  unsupported_target: { status: 409, message: "Grab now is available for movies and series; this item keeps its delay" },
};

/**
 * ST041 — waiting (delay-profile) grabs and "Grab now". The read is admin-only and privacy-scoped.
 * Ending a hold is a guarded mutation: refused centrally under Observe/deny-all by the effect guard,
 * re-authorized here through the mutation guard, and it only marks the durable intent — the normal
 * acquisition path then runs on the next delay sweep (within a minute).
 */
export function registerAcquisitionHoldRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/acquisition/holds", { schema: { tags: ["acquisition"] } }, async (req) => {
    requireAdmin(req);
    const scope = await privacyScope(req, db);
    return { holds: await listHeldAcquisitions(db, { adult: scope.adult }) };
  });

  app.post(
    "/acquisition/holds/:id/grab-now",
    {
      schema: {
        params: z.object({ id: z.string().min(1).max(128) }).strict(),
        tags: ["acquisition"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const grant = await runtime.mutationGuard.authorize("acquisition.delays.grab_now", "acquire");
      if (!grant.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 403);
      const row = await db
        .selectFrom("acquisition_delays")
        .select(["resource_ref"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (row && isAdultRef(row.resource_ref) && !(await privacyScope(req, db)).adult)
        throw new AppError(ErrorCode.NOT_FOUND, REFUSAL.not_found!.message, 404);
      const result = await endAcquisitionHold(db, id, actor.id);
      if (!result.ended) {
        const refusal = REFUSAL[result.reason]!;
        throw new AppError(
          refusal.status === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
          refusal.message,
          refusal.status
        );
      }
      await runtime.events.append("acquisition.delay.hold_ended", {
        correlationId: req.id,
        resourceRef: result.view.resourceRef,
        payload: { delayId: id, actor: actor.id },
      });
      return { ended: true, hold: result.view };
    }
  );
}
