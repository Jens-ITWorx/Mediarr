import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { assertFileVisible } from "../services/adultScope.js";
import { applyImportRevert, ImportRevertError, previewImportRevert } from "../services/importRevert.js";
import type { Runtime } from "../services/runtime.js";

/**
 * OP098 (owner decision 2026-11-11): undo a moved video import by moving the file back to where it
 * came from. Preview is read only; apply needs a write grant (Observe refuses it centrally and in
 * the broker).
 */
export function registerImportRevertRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const params = z.object({ fileAssetId: z.string().min(1).max(128) });
  app.get("/files/:fileAssetId/import-revert", { schema: { params, tags: ["files"] } }, async (req) => {
    requireAdmin(req);
    const { fileAssetId } = req.params as { fileAssetId: string };
    await assertFileVisible(req, db, fileAssetId);
    return previewImportRevert(db, runtime.workbench.roots(), fileAssetId);
  });
  app.post(
    "/files/:fileAssetId/import-revert",
    { schema: { params, body: z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), tags: ["files"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const { fileAssetId } = req.params as { fileAssetId: string };
      await assertFileVisible(req, db, fileAssetId);
      try {
        return await applyImportRevert({
          db,
          roots: runtime.workbench.roots(),
          authorizeWrite: async () => {
            const grant = await runtime.effectBroker.authorize("FILESYSTEM_WRITE", "import.revert");
            return grant.granted ? grant.capability : null;
          },
          appendEvent: (type, input) => runtime.events.append(type, input),
          fileAssetId,
          token: (req.body as { token: string }).token,
          actorId: actor.id,
          correlationId: req.id,
        });
      } catch (error) {
        if (!(error instanceof ImportRevertError)) throw error;
        const status = error.code === "denied" ? 503 : error.code === "failed" ? 500 : 409;
        throw new AppError(
          error.code === "denied" ? ErrorCode.EFFECT_DENIED : ErrorCode.CONFLICT,
          error.message,
          status,
          { reason: `IMPORT_REVERT_${error.code.toUpperCase()}` }
        );
      }
    }
  );
}
