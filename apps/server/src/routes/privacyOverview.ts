import type { Db } from "@mediarr/database";
import { PROVIDER_DESCRIPTORS } from "@mediarr/metadata";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { readAssistantSettings } from "../services/assistant.js";
import type { Runtime } from "../services/runtime.js";

/**
 * FE124: which external services Mediarr is set up to talk to, grouped by the kind of data each
 * receives. Built from the stored configuration only: names and kinds, never hosts, keys, tokens,
 * paths or settings values. Read-only; switching a service off stays on its own settings page (the
 * owner declined separate privacy switches, DECISION_LOG 2026-11-06).
 */
export type PrivacyFlowCategory =
  | "metadata"
  | "indexer"
  | "downloadClient"
  | "mediaServer"
  | "requests"
  | "transcode"
  | "soulseek"
  | "notification"
  | "webPush"
  | "subtitles"
  | "assistant";

export interface PrivacyFlow {
  category: PrivacyFlowCategory;
  /** a display name (provider name or the operator's own label), never a host or URL */
  name: string;
  /** the configured kind (for example "tmdb", "discord", "qbittorrent") */
  kind: string;
  active: boolean;
}

const INTEGRATION_CATEGORY: Record<string, PrivacyFlowCategory> = {
  plex: "mediaServer",
  jellyfin: "mediaServer",
  emby: "mediaServer",
  audiobookshelf: "mediaServer",
  seerr: "requests",
  tdarr: "transcode",
  "cross-seed": "downloadClient",
  slskd: "soulseek",
  // RomM reads the same game folders Mediarr keeps, like a media server reads its libraries
  romm: "mediaServer",
};

const bounded = (value: string): string => (value.length > 80 ? `${value.slice(0, 79)}…` : value);

export async function privacyFlows(db: Db, runtime: Pick<Runtime, "metadataCredentials" | "secretBox">): Promise<PrivacyFlow[]> {
  const flows: PrivacyFlow[] = [];
  for (const descriptor of Object.values(PROVIDER_DESCRIPTORS)) {
    const configured = await runtime.metadataCredentials.isConfigured(descriptor.key, descriptor.credentialKeys).catch(() => false);
    const active = descriptor.credentialKeys.length === 0 ? descriptor.enabledByDefault : configured;
    flows.push({ category: "metadata", name: descriptor.displayName, kind: descriptor.key, active });
  }
  for (const row of await db.selectFrom("indexers").select(["name", "protocol", "enabled"]).orderBy("name").execute())
    flows.push({ category: "indexer", name: bounded(row.name), kind: row.protocol, active: row.enabled === 1 });
  for (const row of await db.selectFrom("download_clients").select(["name", "kind", "enabled"]).orderBy("name").execute())
    flows.push({ category: "downloadClient", name: bounded(row.name), kind: row.kind, active: row.enabled === 1 });
  for (const row of await db.selectFrom("integrations").select(["name", "kind", "enabled"]).orderBy("name").execute())
    flows.push({ category: INTEGRATION_CATEGORY[row.kind] ?? "mediaServer", name: bounded(row.name), kind: row.kind, active: row.enabled === 1 });
  for (const row of await db.selectFrom("notification_targets").select(["name", "kind", "enabled"]).where("kind", "!=", "webpush").orderBy("name").execute())
    flows.push({ category: "notification", name: bounded(row.name), kind: row.kind, active: row.enabled === 1 });
  // Web Push goes through each browser's push service; the content is end-to-end encrypted, the
  // service only sees that a message was sent. Named by push-service origin host, never endpoint.
  const origins = await db.selectFrom("web_push_subscriptions").select("endpoint_origin").distinct().execute();
  for (const row of origins) {
    let host = "";
    try {
      host = new URL(row.endpoint_origin).hostname;
    } catch {
      continue;
    }
    flows.push({ category: "webPush", name: bounded(host), kind: "webpush", active: true });
  }
  for (const row of await db.selectFrom("subtitle_providers").select(["name", "kind", "enabled"]).orderBy("name").execute())
    flows.push({ category: "subtitles", name: bounded(row.name), kind: row.kind, active: row.enabled === 1 });
  const assistant = await readAssistantSettings(db, runtime.secretBox).catch(() => null);
  if (assistant) flows.push({ category: "assistant", name: "Anthropic", kind: "assistant", active: assistant.enabled && assistant.keyPresent });
  return flows;
}

export function registerPrivacyOverviewRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "metadataCredentials" | "secretBox">): void {
  app.get("/privacy/data-flows", { schema: { tags: ["system"] } }, async (req) => {
    requireAdmin(req);
    return { flows: await privacyFlows(db, runtime) };
  });
}
