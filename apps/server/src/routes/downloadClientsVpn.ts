import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import type { SecretBox } from "@mediarr/config";
import type { HttpRequester } from "@mediarr/networking";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { clientVpnConfigSchema, DownloadClientVpn } from "../services/downloadClientVpn.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import type { Runtime } from "../services/runtime.js";

/** Admin-only opt-in configuration; ordinary PUT/POST mode guards remain default-closed. */
export function registerDownloadClientVpnRoutes(app: FastifyInstance, db: Db, http: HttpRequester, box: () => SecretBox | undefined, runtime: Pick<Runtime, "authorizeDatabaseMutation">) {
  // Ordinary download reads must not resolve secret/runtime capabilities during registration.
  let instance: DownloadClientVpn | undefined;
  const service = () => instance ??= new DownloadClientVpn(db, http, box());
  const params = z.object({ id: z.string().uuid() }).strict();
  const body = z.object({ config: clientVpnConfigSchema, token: z.string().min(32).max(256).optional() }).strict();
  app.get("/download-clients/:id/vpn", { schema: { params, tags: ["download-clients"] } }, async req => {
    const scope = await currentAdminReadScope(req, db);
    const result = await service().read((req.params as { id: string }).id);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current client read scope changed.", 403);
    return result;
  });
  app.put("/download-clients/:id/vpn", { schema: { params, body, tags: ["download-clients"] } }, async req => {
    requireAdmin(req); const scope = await currentAdminReadScope(req, db);
    const input = body.parse(req.body);
    const result = await service().save((req.params as { id: string }).id, input.config, input.token, currentAdminDatabaseWrite(req, runtime, "download-client.vpn.configure"));
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current client read scope changed.", 403);
    return result;
  });
  app.post("/download-clients/:id/vpn/observe", { schema: { params, tags: ["download-clients"] } }, async req => {
    const scope = await currentAdminReadScope(req, db);
    const result = await service().observe((req.params as { id: string }).id);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current client read scope changed.", 403);
    return result;
  });
}
