import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { Runtime } from "../services/runtime.js";
import { acceptWebSubPush, verifyWebSubIntent } from "../services/websub.js";

const ID = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * WebSub callback (master TODO 21). Outside /api: the hub has no session, and the unguessable
 * subscription id in the path plus the HMAC signature on every push are this surface's own
 * credentials. POSTs stay behind the deny-all guard (/webhooks/ is a guarded prefix); a push only
 * nudges the source's next poll and its body is never imported.
 */
export function registerWebSubCallback(app: FastifyInstance, db: Db, runtime: Runtime): void {
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: 512 * 1024 },
      (_req, body, done) => done(null, body)
    );

    scope.get("/webhooks/websub/:id", { schema: { hide: true } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const challenge = ID.test(id)
        ? await verifyWebSubIntent(db, id, req.query as Record<string, string | undefined>)
        : null;
      if (challenge === null) return reply.code(404).send();
      return reply.type("text/plain").header("x-content-type-options", "nosniff").send(challenge);
    });

    scope.post("/webhooks/websub/:id", { schema: { hide: true } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!ID.test(id)) return reply.code(404).send();
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const sourceId = await acceptWebSubPush(
        db,
        id,
        req.headers["x-hub-signature"] as string | undefined,
        body,
        runtime.secretBox
      );
      if (sourceId) await runtime.monitor.nudge(sourceId);
      // WebSub: answer 2xx even for a push that fails verification, so a forged one learns nothing
      return reply.code(202).send();
    });
  });
}
