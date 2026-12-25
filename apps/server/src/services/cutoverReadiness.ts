import type { AppConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { backupFreshness, listBackups, readRestorability } from "./backup.js";
import { readCutoverClientPaths, type CutoverPathValidator } from "./cutoverClientPaths.js";
import { connectionsCondition, type LibraryProbe } from "./cutoverConnections.js";
export type { EnabledClient } from "./cutoverClientPaths.js";
import { MigrationTakeoverService, readCutoverDownloadIncidents, type TakeoverState } from "./migrationTakeover.js";
import { sourceReadiness } from "./migrationSourceReadiness.js";
export { ARR_APPS, sourceReadiness } from "./migrationSourceReadiness.js";

export type ChecklistStatus = "pass" | "fail" | "unknown";
export interface ChecklistCondition {
  id: "backup" | "client_paths" | "download_incidents" | "source_apps" | "connections" | "conflicts" | "takeover_mode";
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
  now: number = Date.now(),
  probe?: LibraryProbe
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

  // An empty active queue does not prove that every dispatch was accounted for.
  const incidents = await readCutoverDownloadIncidents(db);
  conditions.push({
    id: "download_incidents",
    status: incidents.criticalIncidents || incidents.unreconciledGrabs ? "fail" : "pass",
    fixAt: "/operations#attention",
    detail: incidents,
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
  conditions.push(await connectionsCondition(db, used, now, probe));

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
