import type { IntegrationKind } from "@mediarr/database";
import type { IntegrationHealth } from "@mediarr/integrations";

/**
 * One status contract for every integration (master TODO 318): state, version, latency, auth,
 * last check, last success and last failure, plus the integration kind's capabilities. The stored
 * `last_health` JSON carries the history fields, so no schema change is needed and older rows
 * (plain IntegrationHealth) still read correctly.
 */
export type IntegrationState = "healthy" | "failing" | "auth-failed" | "unknown" | "disabled";

export interface StoredIntegrationHealth extends IntegrationHealth {
  latencyMs?: number;
  auth?: "ok" | "rejected" | "unknown";
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
}

export interface IntegrationStatus {
  state: IntegrationState;
  version: string | null;
  detail: string | null;
  latencyMs: number | null;
  auth: "ok" | "rejected" | "unknown";
  checkedAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  capabilities: readonly string[];
}

export const INTEGRATION_CAPABILITIES: Record<IntegrationKind, readonly string[]> = {
  seerr: ["test", "request intake", "webhook"],
  tdarr: ["test", "post-import scan"],
  "cross-seed": ["test", "post-import cross-seed search"],
  plex: ["test", "libraries", "targeted refresh", "full refresh"],
  jellyfin: ["test", "libraries", "targeted refresh", "full refresh"],
  emby: ["test", "libraries", "targeted refresh", "full refresh"],
  slskd: ["test", "peer search", "isolated downloads"],
  audiobookshelf: ["test", "libraries", "publish"],
  kavita: ["test", "current account", "exact-file reading progress", "optional library refresh after import"],
  komga: ["test", "current account", "exact-file reading progress", "optional library refresh after import"],
  navidrome: ["test", "current account", "exact-file recorded play counts"],
  lastfm: ["test", "explicit listening period", "reviewed missing-album suggestions"],
  romm: ["test", "platform rescan after games are registered"],
  booklore: ["test", "libraries", "library refresh after import"],
  calibre: ["test", "libraries", "optional ebook handoff after import"],
};

const REJECTED = /\b(rejected|unauthori[sz]ed|forbidden|invalid api key)\b/i;

/** The new stored health: this check plus the success/failure history of the previous one. */
export function recordIntegrationHealth(
  previous: StoredIntegrationHealth | null,
  health: IntegrationHealth,
  latencyMs: number
): StoredIntegrationHealth {
  const auth: StoredIntegrationHealth["auth"] = health.ok
    ? "ok"
    : REJECTED.test(health.detail ?? "")
      ? "rejected"
      : "unknown";
  return {
    ...health,
    latencyMs: Math.max(0, Math.round(latencyMs)),
    auth,
    lastSuccessAt: health.ok ? health.checkedAt : (previous?.lastSuccessAt ?? null),
    lastFailureAt: health.ok ? (previous?.lastFailureAt ?? null) : health.checkedAt,
  };
}

export function parseStoredHealth(raw: string | null): StoredIntegrationHealth | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as StoredIntegrationHealth;
    return value && typeof value === "object" && typeof value.ok === "boolean" ? value : null;
  } catch {
    return null;
  }
}

export function integrationStatus(row: {
  kind: IntegrationKind;
  enabled: number;
  last_health: string | null;
  last_health_at: string | null;
}): IntegrationStatus {
  const health = parseStoredHealth(row.last_health);
  const auth = health?.auth ?? (health?.ok ? "ok" : "unknown");
  const state: IntegrationState =
    row.enabled !== 1
      ? "disabled"
      : !health
        ? "unknown"
        : health.ok
          ? "healthy"
          : auth === "rejected"
            ? "auth-failed"
            : "failing";
  return {
    state,
    version: health?.version ?? null,
    detail: health?.detail ?? null,
    latencyMs: typeof health?.latencyMs === "number" ? health.latencyMs : null,
    auth,
    checkedAt: health?.checkedAt ?? row.last_health_at,
    lastSuccessAt: health?.lastSuccessAt ?? (health?.ok ? health.checkedAt : null),
    lastFailureAt: health?.lastFailureAt ?? (health && !health.ok ? health.checkedAt : null),
    capabilities: INTEGRATION_CAPABILITIES[row.kind] ?? [],
  };
}
