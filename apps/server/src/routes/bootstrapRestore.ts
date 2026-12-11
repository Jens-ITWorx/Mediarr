import type { FastifyInstance } from "fastify";
import type { AppConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { z } from "zod";
import {
  assertBootstrapEmpty,
  assertBootstrapRestoreTrust,
  listBootstrapBackups,
  previewBootstrapRestore,
  stageBootstrapRestore,
} from "../services/bootstrapRestore.js";

const token = { bootstrapToken: z.string().max(4096).optional() };
const name = z.string().regex(/^backup-[A-Za-z0-9-]{1,200}$/);
export function registerBootstrapRestoreRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig
): void {
  const trust = (
    body: { bootstrapToken?: string | undefined },
    remoteAddress: string | undefined
  ) =>
    assertBootstrapRestoreTrust({
      token: body.bootstrapToken,
      expectedToken: config.bootstrapToken?.reveal() ?? null,
      requireToken: config.env === "production" || config.bootstrapToken !== null,
      remoteAddress,
    });
  app.post(
    "/auth/restore/list",
    { schema: { tags: ["auth"], body: z.object(token).strict() } },
    async (req) => {
      trust(req.body as { bootstrapToken?: string }, req.raw.socket.remoteAddress);
      await assertBootstrapEmpty(db, config);
      const result = await listBootstrapBackups(config);
      await assertBootstrapEmpty(db, config);
      return result;
    }
  );
  app.post(
    "/auth/restore/preview",
    { schema: { tags: ["auth"], body: z.object({ ...token, name }).strict() } },
    async (req) => {
      const body = req.body as { bootstrapToken?: string; name: string };
      trust(body, req.raw.socket.remoteAddress);
      await assertBootstrapEmpty(db, config);
      const result = await previewBootstrapRestore(config, body.name);
      await assertBootstrapEmpty(db, config);
      return result;
    }
  );
  app.post(
    "/auth/restore/stage",
    {
      schema: {
        tags: ["auth"],
        body: z.object({ ...token, name, confirmationToken: z.string().uuid() }).strict(),
      },
    },
    async (req, reply) => {
      const body = req.body as { bootstrapToken?: string; name: string; confirmationToken: string };
      trust(body, req.raw.socket.remoteAddress);
      const result = await stageBootstrapRestore(db, config, body.name, body.confirmationToken);
      return reply.code(202).send(result);
    }
  );
}
