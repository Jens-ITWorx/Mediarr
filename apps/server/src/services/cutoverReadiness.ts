import type { AppConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { backupFreshness, listBackups, readRestorability } from "./backup.js";
import { readCutoverClientPaths, type CutoverPathValidator } from "./cutoverClientPaths.js";
export type { EnabledClient } from "./cutoverClientPaths.js";
import { MigrationTakeoverService, type TakeoverState } from "./migrationTakeover.js";
import { sourceReadiness } from "./migrationSourceReadiness.js";
export { ARR_APPS, sourceReadiness } from "./migrationSourceReadiness.js";

export type ChecklistStatus = "pass" | "fail" | "unknown";
export interface ChecklistCondition {
  id: "backup" | "client_paths" | "source_apps" | "connections" | "conflicts" | "takeover_mode";
  status: ChecklistStatus;
  /** Where the operator fixes this condition (an in-app route with anchor). */
  fixAt: string;
  detail: Record<string, unknown>;
}
export interface CutoverChecklist {
  generatedAt: string;
  /** True only when every condition passes. Never performs the takeover transition itself. */
  ready: boolean;
  conditions: ChecklistCondition[];
}

/**
 * ST117: the cutover-day checklist for switching the live folders away from read-only. Every
 * condition is read-only; the list is green only when each one passes, and it never transitions
 * the takeover mode (that stays an explicit preview and transition in the Takeover panel).
 */
export async function cutoverChecklist(
  db: Db,
  config: Pick<AppConfig, "dataDir" | "database"> & Partial<Pick<AppConfig, "mediaRoots">>,
  validateClient: CutoverPathValidator,
  now: number = Date.now()
): Promise<CutoverChecklist> {
  const conditions: ChecklistCondition[] = [];

  // 1. A recent backup and a restore drill that proved one.
  try {
    const newest = listBackups(config)[0] ?? null;
    const restorability = readRestorability(config);
    const freshness = backupFreshness(newest?.createdAt ?? null, restorability.lastAttempt, now);
    const drilled = restorability.lastRestorable !== null;
    conditions.push({
      id: "backup",
      status: newest && !freshness.stale && !freshness.drillFailed && drilled ? "pass" : "fail",
      fixAt: "/system#backup-restore",
      detail: {
        newestAt: newest?.createdAt ?? null,
        stale: freshness.stale,
        drillFailed: freshness.drillFailed,
        lastDrillAt: restorability.lastAttempt?.at ?? null,
        restorableAt: restorability.lastRestorable?.at ?? null,
      },
    });
  } catch {
    conditions.push({
      id: "backup",
      status: "unknown",
      fixAt: "/system#backup-restore",
      detail: { newestAt: null, stale: true, drillFailed: false, lastDrillAt: null, restorableAt: null },
    });
  }

  // 2. Every enabled download client's path mappings are proven against what it reports.
  const paths = await readCutoverClientPaths(db, validateClient, now);
  conditions.push({
    id: "client_paths",
    status: paths.ready ? "pass" : "fail",
    fixAt: "/settings#download-clients",
    detail: { clients: paths.checked, truncated: paths.truncated },
  });

  // 3 + 4. Every donor app that was used for migration is ready, and no conflict is left open.
  const readiness = await sourceReadiness(db, now);
  // Opt-in: only apps with at least one applied instance are part of the cutover.
  const used = readiness.apps.filter((app) => app.verdict === "ready" || app.verdict === "not_ready");
  conditions.push({
    id: "source_apps",
    status:
      !readiness.truncated && used.length > 0 && used.every((app) => app.verdict === "ready")
        ? "pass"
        : "fail",
    fixAt: "/migration#source-readiness",
    detail: {
      apps: used.map((app) => ({
        app: app.app,
        verdict: app.verdict,
        blockers: app.instances
          .filter((instance) => instance.optedIn)
          .reduce((sum, instance) => sum + instance.blockers.length, 0),
      })),
      notStarted: readiness.apps.filter((app) => app.verdict === "not_started").map((app) => app.app),
      optional: readiness.apps.filter((app) => app.verdict === "optional").map((app) => app.app),
    },
  });
  // 3b. What the donors still do on import has a Mediarr replacement: a media-server library update
  // from Radarr/Sonarr/Lidarr Connect needs an enabled Mediarr integration of that kind. Webhooks
  // are listed for review; their donor payload format is not something Mediarr can stand in for.
  conditions.push(await connectionsCondition(db, used));

  const previews = used.flatMap((app) =>
    app.instances.filter((instance) => instance.optedIn).map((instance) => ({ app: app.app, instance }))
  );
  const open = previews.reduce((sum, { instance }) => sum + instance.openConflicts.length, 0);
  conditions.push({
    id: "conflicts",
    status: previews.length > 0 && open === 0 ? "pass" : "fail",
    fixAt: "/migration#migration-source",
    detail: {
      open,
      previews: previews.length,
      byApp: previews
        .filter(({ instance }) => instance.openConflicts.length > 0)
        .map(({ app, instance }) => ({ app, location: instance.location, open: instance.openConflicts.length })),
    },
  });

  // 5. Mediarr is in a governed stage that has watched its own decisions (Shadow, Partial or Full).
  let state: TakeoverState | null = null;
  try {
    state = await new MigrationTakeoverService(db, config).state();
  } catch {
    state = null;
  }
  conditions.push({
    id: "takeover_mode",
    status: !state
      ? "unknown"
      : state.mode === "shadow" || state.mode === "partial" || state.mode === "full"
        ? "pass"
        : "fail",
    fixAt: "/migration#takeover",
    detail: { mode: state?.mode ?? null, updatedAt: state?.updatedAt ?? null },
  });

  return {
    generatedAt: new Date(now).toISOString(),
    ready: conditions.every((condition) => condition.status === "pass"),
    conditions,
  };
}

type UsedApps = Awaited<ReturnType<typeof sourceReadiness>>["apps"];
const CONNECT_APPS = new Set(["radarr", "sonarr", "lidarr"]);

async function connectionsCondition(db: Db, used: UsedApps): Promise<ChecklistCondition> {
  const sources = used.filter((app) => CONNECT_APPS.has(app.app)).flatMap((app) =>
    app.instances.flatMap((instance) => instance.optedIn && instance.configApply
      ? [{ app: app.app, location: instance.location, reportId: instance.configApply.reportId }] : []));
  const reports = sources.length
    ? await db.selectFrom("migration_reports").select(["id", "plan"])
      .where("id", "in", sources.map((source) => source.reportId)).execute()
    : [];
  const plans = new Map(reports.map((row) => [row.id, row.plan]));
  const enabled = await db.selectFrom("integrations").select("kind").where("enabled", "=", 1).execute();
  const replaced = (kind: string) => kind === "plex"
    ? enabled.some((row) => row.kind === "plex")
    : enabled.some((row) => row.kind === "emby" || row.kind === "jellyfin");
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
    if (!Array.isArray(connections)) {
      notChecked.push({ app: source.app, location: source.location });
      continue;
    }
    for (const entry of connections.slice(0, 64) as Record<string, unknown>[]) {
      if (!entry || entry.onImport !== true) continue;
      const name = String(entry.name ?? "").slice(0, 120);
      const host = typeof entry.host === "string" ? entry.host.slice(0, 260) : null;
      if (entry.kind === "plex" || entry.kind === "emby")
        mediaServers.push({ app: source.app, name, kind: entry.kind, host, replaced: replaced(entry.kind) });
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
