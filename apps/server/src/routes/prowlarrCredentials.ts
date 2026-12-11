import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { SafeHttpClient } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { currentAdminProwlarrCredentialsWrite } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { prowlarrCredentialRepair } from "../services/prowlarrCredentials.js";
import type { Runtime } from "../services/runtime.js";

const input = z.object({ url: z.url().max(512), apiKey: z.string().regex(/^[\x21-\x7e]{1,256}$/) }).strict();
const applyInput = input.extend({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export function registerProwlarrCredentials(
  app: FastifyInstance, db: Db, runtime: Runtime, config: Pick<AppConfig, "allowPrivateHosts">,
) {
  const http = new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts, timeoutMs: 6500,
    maxResponseBytes: 2 * 1024 * 1024, maxRedirects: 0, retries: 0 });
  function service() {
    if (!runtime.secretBox)
      throw new AppError(ErrorCode.EFFECT_DENIED, "Prowlarr credential repair requires encrypted credential storage.", 503);
    return prowlarrCredentialRepair(db, http, runtime.secretBox);
  }

  app.post("/migration/prowlarr/credentials/preview", { schema: { body: input, tags: ["migration"] } }, async (req, reply) => {
    const actor = await currentAdminReadScope(req, db);
    const result = await service().preview(req.body as z.infer<typeof input>, actor.key);
    if ((await currentAdminReadScope(req, db)).key !== actor.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current administrator review scope changed.", 403);
    reply.header("cache-control", "no-store");
    return result;
  });

  app.post("/migration/prowlarr/credentials/apply", { schema: { body: applyInput, tags: ["migration"] } }, async (req) => {
    const actor = await currentAdminReadScope(req, db);
    const body = req.body as z.infer<typeof applyInput>;
    const authorize = currentAdminProwlarrCredentialsWrite(req, runtime);
    const { touched, ...result } = await service().apply(body, actor.key, body.revision, async (trx) => {
      await authorize(trx);
      if ((await currentAdminReadScope(req, trx)).key !== actor.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current administrator review scope changed.", 403);
    });
    for (const id of touched) runtime.indexerServices.invalidate?.(id);
    return result;
  });
}
