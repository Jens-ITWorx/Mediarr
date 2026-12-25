import { createHash } from "node:crypto";
import type { Db, IntegrationsTable } from "@mediarr/database";
import type { ChecklistCondition } from "./cutoverReadiness.js";
import type { sourceReadiness } from "./migrationSourceReadiness.js";
import { CONFIGURATION_EVIDENCE_MAX_AGE_MS } from "./migrationSourceEvidence.js";
import { isFreshEvidence } from "./downloadReadiness.js";
import { integrationStatus } from "./integrationStatus.js";

type UsedApps = Awaited<ReturnType<typeof sourceReadiness>>["apps"];
const CONNECT_APPS = new Set(["radarr", "sonarr", "lidarr"]);

export type LibraryProbe = (row: Pick<IntegrationsTable, "kind" | "settings">) => Promise<boolean>;

export async function connectionsCondition(
  db: Db, used: UsedApps, now: number, probe?: LibraryProbe
): Promise<ChecklistCondition> {
  const sources = used.filter((app) => CONNECT_APPS.has(app.app)).flatMap((app) =>
    app.instances.flatMap((instance) => instance.optedIn && instance.configApply
      ? [{ app: app.app, location: instance.location, reportId: instance.configApply.reportId }] : []));
  const reports = sources.length
    ? await db.selectFrom("migration_reports").select(["id", "plan"])
      .where("id", "in", sources.map((source) => source.reportId)).execute()
    : [];
  const plans = new Map(reports.map((row) => [row.id, row.plan]));
  const enabled = await db.selectFrom("integrations")
    .select(["id", "kind", "settings", "enabled", "updated_at", "last_health", "last_health_at"])
    .where("kind", "in", ["plex", "emby", "jellyfin"]).where("enabled", "=", 1).orderBy("id").execute();
  // An enabled entry may point to a different server, or have changed since its last test.
  // Compare only the endpoint. Keep settings, health messages and credentials out of reports.
  const candidates = enabled.flatMap(row => {
    try {
      const url = new URL(JSON.parse(row.settings).url);
      if (!["http:", "https:"].includes(url.protocol)) return [];
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      return [{ row, kind: row.kind === "plex" ? "plex" : "emby", host: url.host.toLowerCase(),
        endpoint: `${url.hostname.toLowerCase()}:${port}` }];
    } catch {
      return [];
    }
  });
  const results = new Map<string, boolean>();
  const verified = async (kind: string, host: string | null) => {
    for (const candidate of candidates) {
      if (candidate.kind !== kind || !host ||
          (candidate.host !== host.toLowerCase() && candidate.endpoint !== host.toLowerCase())) continue;
      const { row } = candidate;
      if (!results.has(row.id)) {
        const status = integrationStatus(row);
        const ok = probe ? await probe(row).catch(() => false)
          : status.state === "healthy" && status.auth === "ok" && !!row.last_health_at &&
            isFreshEvidence(row.last_health_at, CONFIGURATION_EVIDENCE_MAX_AGE_MS, now) &&
            Date.parse(row.last_health_at) >= Date.parse(row.updated_at);
        results.set(row.id, ok);
      }
      if (results.get(row.id)) return true;
    }
    return false;
  };
  const notChecked: { app: string; location: string }[] = [];
  const mediaServers: { app: string; name: string; kind: string; host: string | null; replaced: boolean }[] = [];
  const otherConnections: { app: string; name: string; implementation: string; host: string | null }[] = [];
  for (const source of sources) {
    let connections: unknown;
    try {
      connections = (JSON.parse(plans.get(source.reportId) ?? "null") as { connections?: unknown } | null)?.connections;
    } catch {
      connections = undefined;
    }
    // Reports from before this check carry no Connect evidence: unknown, never "nothing to replace".
    if (!Array.isArray(connections) || connections.length > 64 ||
        connections.some(entry => !entry || typeof entry.onImport !== "boolean" ||
          !["plex", "emby", "webhook", "other"].includes(entry.kind))) {
      notChecked.push({ app: source.app, location: source.location });
      continue;
    }
    for (const entry of connections.slice(0, 64) as Record<string, unknown>[]) {
      if (!entry || entry.onImport !== true) continue;
      const name = String(entry.name ?? "").slice(0, 120);
      const host = typeof entry.host === "string" ? entry.host.slice(0, 260) : null;
      if (entry.kind === "plex" || entry.kind === "emby")
        mediaServers.push({ app: source.app, name, kind: entry.kind, host,
          replaced: await verified(entry.kind, host) });
      else
        otherConnections.push({ app: source.app, name, implementation: String(entry.implementation ?? "").slice(0, 60), host });
    }
  }
  return {
    id: "connections",
    status: mediaServers.some((server) => !server.replaced) ? "fail" : notChecked.length ? "unknown" : "pass",
    fixAt: "/integrations#media-servers",
    detail: { mediaServers, otherConnections, notChecked },
  };
}

/** Reuse only the current request's successful reads inside the final transaction. */
export function captureLibraryProof(probe: LibraryProbe) {
  const verified = new Set<string>();
  const key = (row: Parameters<LibraryProbe>[0]) =>
    createHash("sha256").update(JSON.stringify([row.kind, row.settings])).digest("hex");
  return {
    check: async (row: Parameters<LibraryProbe>[0]) => {
      const ok = await probe(row);
      if (ok) verified.add(key(row));
      return ok;
    },
    replay: async (row: Parameters<LibraryProbe>[0]) => verified.has(key(row)),
  };
}
