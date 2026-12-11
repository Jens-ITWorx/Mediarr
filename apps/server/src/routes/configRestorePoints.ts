import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import type { Runtime } from "../services/runtime.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { audioProfileAuthority } from "../services/audioProfilePolicy.js";
import {
  listConfigRestorePoints,
  previewConfigRestorePoint,
  restoreConfigPoint,
} from "../services/configRestorePoints.js";

export function registerConfigRestorePointRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation" | "reloadNaming" | "secretBox">
): void {
  const params = z.object({ id: z.string().uuid() });
  async function scoped<T>(
    req: Parameters<typeof currentAdminReadScope>[0],
    read: (actorKey: string) => Promise<T>
  ): Promise<T> {
    const scope = await currentAdminReadScope(req, db),
      result = await read(scope.key);
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current configuration read authority changed.", 403);
    return result;
  }
  app.get("/configuration/restore-points", { schema: { tags: ["settings"] } }, (req) =>
    scoped(req, () => listConfigRestorePoints(db))
  );
  app.get("/configuration/restore-points/:id", { schema: { params, tags: ["settings"] } }, (req) =>
    scoped(req, (actorKey) =>
      previewConfigRestorePoint(db, params.parse(req.params).id, runtime.secretBox, actorKey)
    )
  );
  const body = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
  app.post(
    "/configuration/restore-points/:id/restore",
    { schema: { params, body, tags: ["settings"] } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      const authorize = currentAdminDatabaseWrite(req, runtime, "configuration.restore");
      const result = await restoreConfigPoint(
        db,
        params.parse(req.params).id,
        body.parse(req.body).expectedRevision,
        async (trx) => {
          await authorize(trx);
          if ((await currentAdminReadScope(req, trx)).key !== scope.key)
            throw new AppError(
              ErrorCode.FORBIDDEN,
              "Current configuration restore authority changed.",
              403
            );
        },
        runtime.secretBox,
        scope.key,
        { authorizeAudio: audioProfileAuthority(req), actorUserId: req.sessionUser!.id }
      );
      await runtime.reloadNaming();
      return result;
    }
  );
}
