import { AppError, ErrorCode } from "@mediarr/contracts";
import { telegramActionTargetParams, telegramAdminConfigureBody, telegramCallbackUpdateSchema } from "@mediarr/contracts/requests/telegram-download-actions";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import type { Runtime } from "../services/runtime.js";
import type { TelegramDownloadActions } from "../services/telegramDownloadActions.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";

type Ports = Pick<Runtime, "authorizeDatabaseMutation"> & { telegramDownloadActions: TelegramDownloadActions };
export function registerTelegramDownloadActionRoutes(app: FastifyInstance, db: Db, runtime: Ports) {
  app.get("/notifications/targets/:id/telegram-admin-actions", { schema: { params: telegramActionTargetParams } }, async (req, reply) => {
    const scope = await currentAdminReadScope(req, db);
    const state = await runtime.telegramDownloadActions.read((req.params as { id: string }).id, req.sessionUser!.id);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current administration scope changed", 403);
    reply.header("cache-control", "no-store"); return state;
  });
  app.put("/notifications/targets/:id/telegram-admin-actions", { schema: { params: telegramActionTargetParams, body: telegramAdminConfigureBody } }, async (req, reply) => {
    await currentAdminReadScope(req, db);
    const input = req.body as z.infer<typeof telegramAdminConfigureBody>, targetId = (req.params as { id: string }).id;
    const result = await runtime.telegramDownloadActions.configure(targetId, req.sessionUser!.id, input,
      currentAdminDatabaseWrite(req, runtime, "telegram.admin.configure"));
    reply.header("cache-control", "no-store"); reply.code(result.jobId ? 202 : 200); return result;
  });
  // Exact public verifier route only. Root registers this path in the auth and effect inventories.
  // Browser cookies never authorize a callback. Secret header + linked native user/chat + nonce do.
  app.post("/telegram/download-actions/:id/callback", { bodyLimit: 16_384, schema: { params: telegramActionTargetParams } }, async (req, reply) => {
    const rawHeader = req.headers["x-telegram-bot-api-secret-token"];
    const targetId = (req.params as { id: string }).id;
    const result = await runtime.telegramDownloadActions.callback(targetId, typeof rawHeader === "string" ? rawHeader : undefined, req.body);
    const parsed = telegramCallbackUpdateSchema.safeParse(req.body);
    if (parsed.success) {
      // Acknowledgement is an external mutation too; Observe refuses it. Failure never replays work.
      await runtime.telegramDownloadActions.answer(targetId, parsed.data.callback_query.id, result.accepted).catch(() => {});
    }
    reply.header("cache-control", "no-store"); return { ok: true };
  });
}
