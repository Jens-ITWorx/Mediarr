import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { homeAssistantMqttInput } from "../services/homeAssistantMqtt.js";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";

export function registerHomeAssistantMqttRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const path = "/integrations/home-assistant-mqtt", body = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
  app.get(path, { schema: { tags: ["integrations"] } }, async (req, reply) => {
    const scope = await currentAdminReadScope(req, db), settings = await runtime.homeAssistantMqtt.settings();
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current MQTT configuration permission changed", 403);
    reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie"); return settings;
  });
  app.get(`${path}/sensors`, { schema: { tags: ["integrations"] } }, async (req, reply) => {
    const scope = await currentAdminReadScope(req, db), sensors = await runtime.homeAssistantMqtt.preview();
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current MQTT sensor permission changed", 403);
    reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie"); return { sensors, observedAt: new Date().toISOString(), freeSpacePolicy: "minimum-current-root", newTitlesDay: "UTC", stateExpirySeconds: 180 };
  });
  app.put(path, { schema: { body: homeAssistantMqttInput, tags: ["integrations"] } }, req => runtime.homeAssistantMqtt.save(req.body, requireAdmin(req).id, currentAdminDatabaseWrite(req, runtime, "home-assistant.configure")));
  app.post(`${path}/publish`, { schema: { body, tags: ["integrations"] } }, async req => {
    const actor = requireAdmin(req), expected = body.parse(req.body).expectedRevision, authorize = currentAdminDatabaseWrite(req, runtime, "home-assistant.enqueue");
    return db.transaction().execute(async trx => {
      await authorize(trx); await runtime.homeAssistantMqtt.reviewPublication(trx, expected, actor.id);
      const result = await runtime.engine.enqueueInTransaction(trx, "home-assistant.publish", { expectedRevision: expected }, { actorUserId: actor.id, resourceRef: "integration:home-assistant-mqtt", idempotencyKey: `home-assistant:${expected}`, maxAttempts: 1, timeoutMs: 30_000 });
      await authorize(trx); return { jobId: result.id };
    });
  });
}
