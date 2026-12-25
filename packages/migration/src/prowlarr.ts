import type { HttpRequester } from "@mediarr/networking";
import { indexerSiteName } from "./plan.js";
import type { SourceInfo } from "./types.js";

/**
 * Prowlarr reconciliation (P0F slice 2). Mediarr's live indexers were migrated from Sonarr's
 * Prowlarr-synced Torznab entries, so they are Prowlarr's per-indexer endpoints
 * (`http://prowlarr:9696/<id>/api`). This module reads Prowlarr's own view — every indexer with
 * enabled state, protocol, privacy, priority, tags, categories, app profile and its current
 * status (cool-off/failure) — and compares it with what Mediarr holds, indexer by indexer. It is a
 * report: nothing is changed in Mediarr or Prowlarr, and it never carries API keys.
 */

export interface ProwlarrConnection {
  url: string;
  apiKey: string;
}

export interface ProwlarrIndexer {
  id: number;
  name: string;
  enable: boolean;
  protocol: "torrent" | "usenet" | "unknown";
  privacy: string | null;
  priority: number;
  tags: string[];
  appProfile: string | null;
  categories: number[];
  implementation: string | null;
  supportsRss: boolean;
  supportsSearch: boolean;
  status: {
    disabledTill: string | null;
    mostRecentFailure: string | null;
    initialFailure: string | null;
  } | null;
}

export interface ProwlarrState {
  source: SourceInfo;
  indexers: ProwlarrIndexer[];
}

export async function readProwlarrState(
  http: HttpRequester,
  conn: ProwlarrConnection
): Promise<ProwlarrState> {
  const base = conn.url.replace(/\/+$/, "");
  const get = async <T>(route: string, optional = true): Promise<T | null> => {
    try {
      const res = await http.request(`${base}/api/v1${route}`, {
        headers: { "x-api-key": conn.apiKey, accept: "application/json" },
      });
      return res.json() as T;
    } catch (err) {
      if (optional) return null;
      throw err;
    }
  };
  const status = await get<{ version?: string }>("/system/status", false);
  const indexers = (await get<Record<string, unknown>[]>("/indexer", false)) ?? [];
  const statuses = (await get<Record<string, unknown>[]>("/indexerstatus")) ?? [];
  const profiles = (await get<Record<string, unknown>[]>("/appprofile")) ?? [];
  const tags = (await get<{ id?: number; label?: string }[]>("/tag")) ?? [];
  const statusById = new Map(statuses.map((s) => [num(s.indexerId), s]));
  const profileById = new Map(profiles.map((p) => [num(p.id), str(p.name)]));
  const tagById = new Map(tags.map((t) => [t.id, t.label ?? ""]));

  return {
    source: { app: "prowlarr", version: status?.version ?? null, location: base },
    indexers: indexers
      .map((ix): ProwlarrIndexer | null => {
        const id = num(ix.id);
        if (id == null) return null;
        const st = statusById.get(id);
        const caps = (ix.capabilities as { categories?: { id?: number }[] } | undefined) ?? {};
        const protocolRaw = str(ix.protocol);
        return {
          id,
          name: str(ix.name) ?? `indexer ${id}`,
          enable: ix.enable !== false,
          protocol: protocolRaw === "torrent" || protocolRaw === "usenet" ? protocolRaw : "unknown",
          privacy: str(ix.privacy),
          priority: num(ix.priority) ?? 25,
          tags: (Array.isArray(ix.tags) ? ix.tags : []).map(
            (t) => tagById.get(t as number) ?? String(t)
          ),
          appProfile: profileById.get(num(ix.appProfileId)) ?? null,
          categories: (caps.categories ?? [])
            .map((c) => c.id)
            .filter((c): c is number => typeof c === "number"),
          implementation: str(ix.implementation),
          supportsRss: ix.supportsRss !== false,
          supportsSearch: ix.supportsSearch !== false,
          status: st
            ? {
                disabledTill: str(st.disabledTill),
                mostRecentFailure: str(st.mostRecentFailure),
                initialFailure: str(st.initialFailure),
              }
            : null,
        };
      })
      .filter((i): i is ProwlarrIndexer => i != null),
  };
}

// ---------------------------------------------------------------------------
// comparison
// ---------------------------------------------------------------------------

export interface MediarrIndexerView {
  id: string;
  name: string;
  protocol: string;
  url: string;
  enabled: boolean;
  priority: number;
  /** evidence-based state from the observatory, when known */
  state?: string | null;
}

export interface IndexerDiff {
  field: "enabled" | "priority" | "protocol";
  mediarr: string | number | boolean;
  prowlarr: string | number | boolean;
}

export interface ProwlarrReconcileReport {
  source: SourceInfo;
  mode: "preview";
  generatedAt: string;
  counts: {
    prowlarr: number;
    prowlarrEnabled: number;
    prowlarrDisabledTemporarily: number;
    mediarr: number;
    matched: number;
    withDifferences: number;
    missingInMediarr: number;
    extraInMediarr: number;
  };
  dependencies: {
    enabledProxy: number;
    disabledProxy: number;
    enabledOther: number;
    enabledMissing: number;
  };
  matched: {
    prowlarrId: number;
    name: string;
    mediarrId: string;
    mediarrState: string | null;
    route: "proxy" | "unverified";
    prowlarr: Pick<
      ProwlarrIndexer,
      "enable" | "protocol" | "privacy" | "priority" | "tags" | "appProfile" | "status"
    > & { categories: number };
    diffs: IndexerDiff[];
  }[];
  missingInMediarr: {
    prowlarrId: number;
    name: string;
    enable: boolean;
    protocol: string;
    privacy: string | null;
    priority: number;
    tags: string[];
    /** ST120: false when Prowlarr says the indexer cannot search (it is then not taken over) */
    supportsSearch?: boolean;
    reason: string;
  }[];
  extraInMediarr: { mediarrId: string; name: string; url: string; reason: string }[];
}

/** Prowlarr's numeric id when a Mediarr indexer URL is one of Prowlarr's per-indexer endpoints. */
export function prowlarrIdFromUrl(url: string, prowlarrBase: string): number | null {
  try {
    const u = new URL(url);
    const base = new URL(prowlarrBase);
    const prefix = base.pathname.replace(/\/+$/, "");
    if (u.origin !== base.origin || !u.pathname.startsWith(`${prefix}/`)) return null;
    const m = /^\/(\d+)\/api\/?$/.exec(u.pathname.slice(prefix.length));
    return m ? Number.parseInt(m[1]!, 10) : null;
  } catch {
    return null;
  }
}

export function reconcileWithProwlarr(
  mediarr: MediarrIndexerView[],
  state: ProwlarrState
): ProwlarrReconcileReport {
  const byId = new Map<number, MediarrIndexerView>();
  const byName = new Map<string, MediarrIndexerView>();
  const dependencies = { enabledProxy: 0, disabledProxy: 0, enabledOther: 0, enabledMissing: 0 };
  for (const m of mediarr) {
    const id = prowlarrIdFromUrl(m.url, state.source.location);
    if (id != null) {
      if (!byId.has(id)) byId.set(id, m);
      if (m.enabled) dependencies.enabledProxy++;
      else dependencies.disabledProxy++;
    } else if (m.enabled) {
      dependencies.enabledOther++;
    }
    const n = indexerSiteName(m.name);
    if (!byName.has(n)) byName.set(n, m);
  }
  const claimed = new Set<string>();
  const report: ProwlarrReconcileReport = {
    source: state.source,
    mode: "preview",
    generatedAt: new Date().toISOString(),
    counts: {
      prowlarr: state.indexers.length,
      prowlarrEnabled: state.indexers.filter((i) => i.enable).length,
      prowlarrDisabledTemporarily: state.indexers.filter(
        (i) => i.status?.disabledTill && Date.parse(i.status.disabledTill) > Date.now()
      ).length,
      mediarr: mediarr.length,
      matched: 0,
      withDifferences: 0,
      missingInMediarr: 0,
      extraInMediarr: 0,
    },
    dependencies,
    matched: [],
    missingInMediarr: [],
    extraInMediarr: [],
  };

  for (const p of state.indexers) {
    const m = byId.get(p.id) ?? byName.get(indexerSiteName(p.name));
    if (!m || claimed.has(m.id)) {
      report.counts.missingInMediarr++;
      if (p.enable) dependencies.enabledMissing++;
      report.missingInMediarr.push({
        prowlarrId: p.id,
        name: p.name,
        enable: p.enable,
        protocol: p.protocol,
        privacy: p.privacy,
        priority: p.priority,
        tags: p.tags,
        supportsSearch: p.supportsSearch,
        reason: !p.enable
          ? "disabled in Prowlarr (sync profiles skip disabled indexers)"
          : p.protocol === "usenet"
            ? "usenet indexer; Mediarr's migrated set came from a torrent-only sync"
            : !p.supportsSearch
              ? "indexer does not support search"
              : "not present in Mediarr — add it via Migration (prowlarr) or as a Torznab indexer",
      });
      continue;
    }
    claimed.add(m.id);
    const diffs: IndexerDiff[] = [];
    if (m.enabled !== p.enable)
      diffs.push({ field: "enabled", mediarr: m.enabled, prowlarr: p.enable });
    if (m.priority !== p.priority)
      diffs.push({ field: "priority", mediarr: m.priority, prowlarr: p.priority });
    const expectedProtocol = p.protocol === "usenet" ? "newznab" : "torznab";
    // A site definition searches the site itself and no longer needs Prowlarr's protocol.
    const direct = m.protocol === "definition";
    if (p.enable && (!m.enabled || (!direct && (p.protocol === "unknown" || m.protocol !== expectedProtocol))))
      dependencies.enabledMissing++;
    if (!direct && m.protocol !== expectedProtocol)
      diffs.push({ field: "protocol", mediarr: m.protocol, prowlarr: expectedProtocol });
    report.counts.matched++;
    if (diffs.length > 0) report.counts.withDifferences++;
    report.matched.push({
      prowlarrId: p.id,
      name: p.name,
      mediarrId: m.id,
      mediarrState: m.state ?? null,
      route: prowlarrIdFromUrl(m.url, state.source.location) === p.id ? "proxy" : "unverified",
      prowlarr: {
        enable: p.enable,
        protocol: p.protocol,
        privacy: p.privacy,
        priority: p.priority,
        tags: p.tags,
        appProfile: p.appProfile,
        status: p.status,
        categories: p.categories.length,
      },
      diffs,
    });
  }
  for (const m of mediarr) {
    if (claimed.has(m.id)) continue;
    const id = prowlarrIdFromUrl(m.url, state.source.location);
    report.counts.extraInMediarr++;
    report.extraInMediarr.push({
      mediarrId: m.id,
      name: m.name,
      url: m.url,
      reason:
        id != null
          ? `points at Prowlarr indexer #${id}, which no longer exists there`
          : "not a Prowlarr endpoint (direct indexer)",
    });
  }
  return report;
}

// ---------------------------------------------------------------------------
// ST120 — take over indexers that exist only in Prowlarr
// ---------------------------------------------------------------------------

export interface ProwlarrTakeoverItem {
  prowlarrId: number;
  name: string;
  protocol: "torznab" | "newznab";
  /** Prowlarr's per-indexer endpoint; the Prowlarr API key authenticates it */
  url: string;
  enabled: boolean;
  priority: number;
}

export type ProwlarrTakeoverRefusal =
  | "not_in_prowlarr"
  | "already_in_mediarr"
  | "unknown_protocol"
  | "no_search";

export interface ProwlarrTakeoverPlan {
  source: SourceInfo;
  items: ProwlarrTakeoverItem[];
  refused: { prowlarrId: number; name: string | null; reason: ProwlarrTakeoverRefusal }[];
}

/**
 * Plan the explicit, operator-selected takeover of indexers that exist only in Prowlarr. Each one
 * becomes Prowlarr's own per-indexer Torznab/Newznab endpoint — the same shape Sonarr/Radarr's
 * Prowlarr sync creates — so matching by endpoint id keeps working afterwards. Indexers that
 * already match, cannot search, or have an unknown protocol are refused, never guessed.
 */
export function planProwlarrTakeover(
  mediarr: MediarrIndexerView[],
  state: ProwlarrState,
  selectedIds: readonly number[]
): ProwlarrTakeoverPlan {
  const report = reconcileWithProwlarr(mediarr, state);
  const missing = new Set(report.missingInMediarr.map((item) => item.prowlarrId));
  const base = state.source.location.replace(/\/+$/, "");
  const plan: ProwlarrTakeoverPlan = { source: state.source, items: [], refused: [] };
  for (const id of [...new Set(selectedIds)].sort((a, b) => a - b)) {
    const indexer = state.indexers.find((item) => item.id === id);
    if (!indexer) plan.refused.push({ prowlarrId: id, name: null, reason: "not_in_prowlarr" });
    else if (!missing.has(id))
      plan.refused.push({ prowlarrId: id, name: indexer.name, reason: "already_in_mediarr" });
    else if (indexer.protocol === "unknown")
      plan.refused.push({ prowlarrId: id, name: indexer.name, reason: "unknown_protocol" });
    else if (!indexer.supportsSearch)
      plan.refused.push({ prowlarrId: id, name: indexer.name, reason: "no_search" });
    else
      plan.items.push({
        prowlarrId: id,
        name: `${indexer.name} (Prowlarr)`.slice(0, 120),
        protocol: indexer.protocol === "usenet" ? "newznab" : "torznab",
        url: `${base}/${id}/api`,
        enabled: indexer.enable,
        priority: indexer.priority,
      });
  }
  return plan;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
