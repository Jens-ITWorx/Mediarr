import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  requestSchema,
  postMigrationFormatsRepairApplyBodySchema,
  postMigrationFormatsRepairApplyBodySchema_9006,
} from "@mediarr/contracts/requests/formatRepair";
import type { Db } from "@mediarr/database";
import {
  applyFormatRepair,
  FormatRepairConflict,
  previewFormatRepair,
  type FormatRepairRequest,
} from "@mediarr/migration";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";

export function registerFormatRepairRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.post(
    "/migration/formats/repair/preview",
    {
      schema: { tags: ["migration"], body: requestSchema },
    },
    async (req) => {
      requireAdmin(req);
      try {
        return await previewFormatRepair(db, req.body as FormatRepairRequest);
      } catch (error) {
        throw repairError(error);
      }
    }
  );
  app.post(
    "/migration/formats/repair/apply",
    {
      schema: {
        tags: ["migration"],
        body: requestSchema.extend({
          previewHash: postMigrationFormatsRepairApplyBodySchema,
          reviewed: postMigrationFormatsRepairApplyBodySchema_9006,
        }),
      },
    },
    async (req) => {
      requireAdmin(req);
      const grant = await runtime.mutationGuard.authorize("migration.formats.repair", "mutate");
      if (!grant.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 403);
      const body = req.body as FormatRepairRequest & { previewHash: string; reviewed: boolean };
      try {
        return await applyFormatRepair(db, body, body.previewHash, body.reviewed);
      } catch (error) {
        throw repairError(error);
      }
    }
  );
}

function repairError(error: unknown): AppError {
  const conflict = error instanceof FormatRepairConflict;
  return new AppError(
    conflict ? ErrorCode.CONFLICT : ErrorCode.VALIDATION_FAILED,
    error instanceof Error ? error.message : "Custom-format repair failed",
    conflict ? 409 : 400
  );
}
