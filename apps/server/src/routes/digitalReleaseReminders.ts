import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { digitalReleaseSettingsBody, readDigitalReleaseSettings, saveDigitalReleaseSettings } from "../services/digitalReleaseReminders.js";

export function registerDigitalReleaseReminderRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation" | "scheduler">) {
  app.get("/notifications/digital-release-reminders", { schema: { tags: ["notifications"] } }, async (req, reply) => {
    const scope = await currentAdminReadScope(req, db), result = await readDigitalReleaseSettings(db);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current reminder settings scope changed", 403);
    reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
    return result;
  });
  app.put("/notifications/digital-release-reminders", { schema: { body: digitalReleaseSettingsBody, tags: ["notifications"] } }, async (req, reply) => {
    const result = await saveDigitalReleaseSettings(db, digitalReleaseSettingsBody.parse(req.body), currentAdminDatabaseWrite(req, runtime, "notifications.digital-release.configure"));
    if (result.enabled) await runtime.scheduler.define("notifications-sweep", "notifications.sweep", { kind: "interval", everyMs: 60_000 }, null);
    reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
    return result;
  });
}
