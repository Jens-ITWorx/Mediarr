import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import { MediaServerClient } from "@mediarr/integrations";
import { SafeHttpClient } from "@mediarr/networking";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { openSettings, sealSettings } from "../services/secret-fields.js";
import { integrationConfigurationRevision } from "./integrations.js";

const params = z.object({ id: z.uuid() }).strict();
const revisionBody = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const saveBody = revisionBody.extend({ accountId: z.string().regex(/^[1-9]\d{0,15}$/).nullable() }).strict();

/** Explicit token-account binding, independent of the existing Plex credential/code-link editor. */
export function registerPlexMusicAccountRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const http = new SafeHttpClient({ allowPrivateHosts: [], maxRedirects: 0 });
  const load = async (connection: Db, id: string) => {
    const row = await connection.selectFrom("integrations").selectAll().where("id", "=", id)
      .where(sql<boolean>`length(settings)<=262144`).executeTakeFirst();
    if (!row || row.kind !== "plex") throw new AppError(ErrorCode.NOT_FOUND, "Plex connection is unavailable", 404);
    return row;
  };
  app.get("/integrations/:id/music-account", { schema: { params, tags: ["integrations"] } }, async (req, reply) => {
    const scope = await currentAdminReadScope(req, db), row = await load(db, (req.params as {id:string}).id);
    const settings = openSettings(row.settings, runtime.secretBox);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current account permission changed", 403);
    reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
    return { revision: integrationConfigurationRevision(row), accountId: typeof settings.userId === "string" && /^[1-9]\d{0,15}$/.test(settings.userId) ? settings.userId : null };
  });
  app.post("/integrations/:id/music-account/preview", { schema: { params, body: revisionBody, tags: ["integrations"] } }, async (req, reply) => {
    const scope = await currentAdminReadScope(req, db), id = (req.params as {id:string}).id;
    const expected = (req.body as z.infer<typeof revisionBody>).expectedRevision;
    const row = await load(db, id);
    if (row.enabled !== 1 || integrationConfigurationRevision(row) !== expected) throw new AppError(ErrorCode.CONFLICT, "Plex connection changed; reload before inspecting its account", 409);
    const settings = openSettings(row.settings, runtime.secretBox);
    if (typeof settings.token !== "string" || !settings.token || typeof settings.url !== "string") throw new AppError(ErrorCode.CONFLICT, "Link or save the Plex connection first", 409);
    const controller = new AbortController(), abort = () => controller.abort(), close = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted", abort); reply.raw.once("close", close); if (req.raw.aborted) abort();
    const assertCurrent = async () => {
      controller.signal.throwIfAborted();
      if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current account permission changed", 403);
      if (integrationConfigurationRevision(await load(db, id)) !== expected) throw new AppError(ErrorCode.CONFLICT, "Plex connection changed; reload its account", 409);
    };
    try {
      const client = new MediaServerClient(http, "plex", { url: settings.url, token: settings.token });
      const accountId = await runtime.metadataGovernor.schedule("music-playlists", "foreground", async () => { await assertCurrent(); return client.musicAccount(controller.signal); }, controller.signal);
      await assertCurrent(); reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
      return { revision: expected, accountId };
    } catch (error) {
      controller.signal.throwIfAborted(); if (error instanceof AppError) throw error;
      throw new AppError(ErrorCode.INTERNAL, "Plex account could not be confirmed", 503);
    } finally { req.raw.removeListener("aborted", abort); reply.raw.removeListener("close", close); }
  });
  app.put("/integrations/:id/music-account", { schema: { params, body: saveBody, tags: ["integrations"] } }, async req => {
    const id = (req.params as {id:string}).id, body = req.body as z.infer<typeof saveBody>;
    const authorize = currentAdminDatabaseWrite(req, runtime, "plex.music-account.edit");
    const revision = await db.transaction().execute(async trx => {
      await authorize(trx); const row = await load(trx, id);
      if (integrationConfigurationRevision(row) !== body.expectedRevision) throw new AppError(ErrorCode.CONFLICT, "Plex connection changed; reload before saving its account", 409);
      const settings = openSettings(row.settings, runtime.secretBox);
      const updated = await trx.updateTable("integrations").set({ settings: sealSettings({ ...settings, userId: body.accountId, mediarrMusicAccountRevision: randomUUID() }, runtime.secretBox), updated_at: nowIso() })
        .where("id", "=", id).where("settings", "=", row.settings).where("updated_at", "=", row.updated_at).executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Plex connection changed; reload before saving its account", 409);
      await authorize(trx); return integrationConfigurationRevision(await load(trx, id));
    });
    return { ok: true as const, revision };
  });
}
