import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { completionWebhookInput, readCompletionWebhook, saveCompletionWebhook } from "../services/completionWebhook.js";

export function registerCompletionWebhookRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  app.get("/system/completion-monitor", { schema: { tags: ["ops"] } }, async (req) => {
    await currentAdminReadScope(req, db);
    const result = await readCompletionWebhook(db);
    await currentAdminReadScope(req, db); return result;
  });
  app.put("/system/completion-monitor", { schema: { body: completionWebhookInput, tags: ["ops"] } }, async (req) => {
    return saveCompletionWebhook(db, completionWebhookInput.parse(req.body), runtime.secretBox,
      currentAdminDatabaseWrite(req, runtime, "operations.completion-monitor.configure"));
  });
}
