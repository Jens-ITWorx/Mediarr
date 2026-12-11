import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { putSystemUpdatesSettingsBodySchema } from "@mediarr/contracts/requests/updates";
import type { Db } from "@mediarr/database";
import { SafeHttpClient } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import {
  RELEASE_CHANNELS,
  SETTING_AUTO_CHECK,
  buildUpdateStatus,
  putSetting,
  type ReleaseChannel,
} from "../services/updates.js";

/**
 * Update / Release Center routes (§21–§25).
 *
 * There is deliberately NO "apply update" endpoint. Mediarr reports; the operator applies. The check
 * endpoint makes an outbound request, so it goes through the effect broker like any other external
 * call and is denied under Observe.
 */
export function registerUpdateRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "dataDir" | "allowPrivateHosts">
): void {
  const http = new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts ?? [] });

  /**
   * ST113: the versions of the parts Mediarr depends on, side by side — the yt-dlp extractor, the
   * imported indexer definitions and each configured Tdarr server (as last reported by its health
   * check). Read only; nothing is contacted. Unknown stays null.
   */
  app.get("/system/components", { schema: { tags: ["updates"] } }, async (req) => {
    requireAdmin(req);
    const ytdlp = await Promise.all([runtime.ytdlpUpdates.state(), runtime.ytdlpUpdates.resolve()]).catch(() => null);
    const definitions = await db
      .selectFrom("indexer_definitions")
      .select((eb) => [eb.fn.countAll<number>().as("count"), eb.fn.max("imported_at").as("latest")])
      .executeTakeFirst();
    const tdarr = await db
      .selectFrom("integrations")
      .select(["id", "name", "last_health", "last_health_at"])
      .where("kind", "=", "tdarr")
      .orderBy("name")
      .execute();
    const healthVersion = (raw: string | null): string | null => {
      if (!raw) return null;
      try {
        const value = (JSON.parse(raw) as { version?: unknown }).version;
        return typeof value === "string" && value.length <= 64 ? value : null;
      } catch {
        return null;
      }
    };
    return {
      components: [
        {
          key: "yt-dlp",
          name: "yt-dlp",
          version: ytdlp?.[1].version ?? null,
          source: ytdlp?.[1].source ?? null,
          date: ytdlp?.[0].lastCheckAt ?? null,
        },
        {
          key: "indexer-definitions",
          name: null,
          version: null,
          count: Number(definitions?.count ?? 0),
          date: (definitions?.latest as string | null | undefined) ?? null,
        },
        ...tdarr.map((row) => ({
          key: "tdarr",
          name: row.name,
          version: healthVersion(row.last_health),
          date: row.last_health_at,
        })),
      ],
    };
  });

  /** What is running, what is available, and whether this instance can safely take it. */
  app.get("/system/updates", { schema: { tags: ["updates"] } }, async (req) => {
    requireAdmin(req);
    return buildUpdateStatus(db, config, http);
  });

  /** Ask the configured source what it has. External call → broker-authorized. */
  app.post("/system/updates/check", { schema: { tags: ["updates"] } }, async (req) => {
    requireAdmin(req);
    const grant = await runtime.effectBroker.authorize("EXTERNAL_MUTATION", "updates.check");
    if (!grant.granted) {
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        grant.reason ?? "external calls are suppressed in the current runtime mode",
        503
      );
    }
    return buildUpdateStatus(db, config, http, { check: true });
  });

  app.put(
    "/system/updates/settings",
    {
      schema: {
        body: putSystemUpdatesSettingsBodySchema,
        tags: ["updates"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as {
        channel?: ReleaseChannel;
        manifestUrl?: string | null;
        autoCheck?: boolean;
      };
      if (body.channel !== undefined) {
        await putSetting(db, "release.channel", body.channel);
      }
      if (body.autoCheck !== undefined) {
        await putSetting(db, SETTING_AUTO_CHECK, body.autoCheck ? "true" : null);
      }
      if (body.manifestUrl !== undefined) {
        await putSetting(db, "release.manifestUrl", body.manifestUrl);
        // A different source invalidates what the previous one said.
        await putSetting(db, "release.cachedManifest", null);
        await putSetting(db, "release.lastCheckError", null);
      }
      return {
        ok: true as const,
        channels: RELEASE_CHANNELS,
        status: await buildUpdateStatus(db, config, http),
      };
    }
  );
}
