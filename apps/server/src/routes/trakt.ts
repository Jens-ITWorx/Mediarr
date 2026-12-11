import { randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { SafeHttpClient } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import {
  TRAKT_REPORT_SETTING,
  pollTraktDeviceCode,
  startTraktDeviceCode,
  traktLinked,
  traktRelinkRequired,
  traktReportEnabled,
  unlinkTrakt,
} from "../services/trakt.js";

/**
 * FE092 + FE094 (owner decision 2026-11-11): link the operator's own Trakt account with a device
 * code, see whether it is linked, switch collection reporting on or off, and unlink. Tokens stay in
 * the sealed provider credential store; the browser only ever sees the short user code.
 */
export function registerTraktRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const http = new SafeHttpClient({ allowPrivateHosts: [] });
  const credentials = runtime.metadataCredentials;
  const pending = new Map<string, { deviceCode: string; expires: number }>();

  app.get("/integrations/trakt", { schema: { tags: ["integrations"] } }, async (req) => {
    requireAdmin(req);
    const clientId = await credentials.resolve("trakt", "TRAKT_CLIENT_ID");
    const clientSecret = await credentials.resolve("trakt", "TRAKT_CLIENT_SECRET");
    const lastSync = await db
      .selectFrom("trakt_watched")
      .select((eb) => [eb.fn.max("synced_at").as("at"), eb.fn.countAll<number>().as("count")])
      .executeTakeFirst();
    return {
      clientConfigured: Boolean(clientId),
      secretConfigured: Boolean(clientSecret),
      linked: await traktLinked(credentials),
      relinkRequired: await traktRelinkRequired(credentials),
      reportCollection: await traktReportEnabled(db),
      lastSyncAt: (lastSync?.at as string | null | undefined) ?? null,
      watchedCount: Number(lastSync?.count ?? 0),
    };
  });

  app.post("/integrations/trakt/link", { schema: { tags: ["integrations"] } }, async (req) => {
    requireAdmin(req);
    const clientId = await credentials.resolve("trakt", "TRAKT_CLIENT_ID");
    if (!clientId || !(await credentials.resolve("trakt", "TRAKT_CLIENT_SECRET")))
      throw new AppError(ErrorCode.CONFLICT, "Fill in your Trakt client id and client secret first.", 409, {
        reason: "TRAKT_CLIENT_MISSING",
      });
    const code = await startTraktDeviceCode(http, clientId);
    const now = Date.now();
    for (const [key, entry] of pending) if (entry.expires <= now) pending.delete(key);
    const linkId = randomUUID();
    pending.set(linkId, { deviceCode: code.deviceCode, expires: now + code.expiresInSeconds * 1000 });
    return {
      linkId,
      userCode: code.userCode,
      verificationUrl: code.verificationUrl,
      intervalSeconds: code.intervalSeconds,
      expiresAt: new Date(now + code.expiresInSeconds * 1000).toISOString(),
    };
  });

  app.post(
    "/integrations/trakt/link/:linkId/check",
    { schema: { params: z.object({ linkId: z.string().uuid() }), tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { linkId } = req.params as { linkId: string };
      const entry = pending.get(linkId);
      if (!entry || entry.expires <= Date.now()) {
        pending.delete(linkId);
        return { state: "expired" as const };
      }
      const state = await pollTraktDeviceCode(http, credentials, entry.deviceCode, async () => {
        // The callback shares the account's commit queue: a new account cannot inherit the
        // previous account's watched snapshot, and a late old refresh cannot restore it.
        await db.deleteFrom("trakt_watched").execute();
      });
      if (state !== "pending") pending.delete(linkId);
      if (state === "linked") {
        pending.clear();
        req.log.warn({ actorId: req.sessionUser?.id }, "Trakt account linked");
        await runtime.engine
          .enqueue("trakt.watched-sync", {}, { idempotencyKey: "trakt.watched-sync:link", correlationId: req.id })
          .catch(() => undefined);
      }
      return { state };
    }
  );

  app.delete("/integrations/trakt/link", { schema: { tags: ["integrations"] } }, async (req) => {
    requireAdmin(req);
    pending.clear();
    await unlinkTrakt(credentials);
    await db.deleteFrom("trakt_watched").execute();
    return { linked: false };
  });

  app.put(
    "/integrations/trakt/settings",
    { schema: { body: z.object({ reportCollection: z.boolean() }).strict(), tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { reportCollection } = req.body as { reportCollection: boolean };
      const value = reportCollection ? "1" : "0";
      const now = nowIso();
      await db
        .insertInto("app_settings")
        .values({ key: TRAKT_REPORT_SETTING, value, updated_at: now })
        .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
        .execute();
      return { reportCollection };
    }
  );
}
