import { t } from "../i18n/messages.js";
import { formatRecent } from "./format.js";

/** ST115/ST116: the server's per donor app summary (GET /migration/source-readiness). */
export interface SourceActivity {
  reportId: string;
  at: string;
  counts: Record<string, number>;
}
export interface SourceBlocker {
  code: string;
  at?: string;
  count?: number;
}
export interface SourceInstance {
  location: string;
  lastPreview: SourceActivity | null;
  configApply: SourceActivity | null;
  filesApply: SourceActivity | null;
  prowlarrReconcile: SourceActivity | null;
  activeProxyIndexers?: { id: string; configuredAt: string }[];
  shadowComparison: SourceActivity | null;
  openConflicts: { area: string; name: string }[];
  blockers: SourceBlocker[];
  ready: boolean;
  /** Applied donor instances and sources of active Prowlarr proxies count for cutover. */
  optedIn: boolean;
}
export type SourceVerdict = "ready" | "not_ready" | "not_started" | "optional";
export interface SourceApp {
  app: string;
  verdict: SourceVerdict;
  lastActivityAt: string | null;
  instances: SourceInstance[];
  downloadsChecked: false;
}
export interface SourceReadiness {
  generatedAt: string;
  apps: SourceApp[];
  truncated: boolean;
  seerr: { personas: Record<string, { urlBase: string; tokenIssued: boolean }> };
}

/** ST117: one condition of the cutover-day checklist (GET /migration/cutover-checklist). */
export type ConditionId = "backup" | "client_paths" | "download_incidents" | "source_apps" | "connections" | "conflicts" | "takeover_mode";
export interface ChecklistCondition {
  id: ConditionId;
  status: "pass" | "fail" | "unknown";
  fixAt: string;
  detail: Record<string, unknown>;
}
export interface CutoverChecklist {
  generatedAt: string;
  ready: boolean;
  conditions: ChecklistCondition[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isDate = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

function activityOk(value: unknown): boolean {
  if (value === null) return true;
  return (
    isObject(value) &&
    typeof value.reportId === "string" &&
    isDate(value.at) &&
    isObject(value.counts) &&
    Object.values(value.counts).every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

function instanceOk(value: unknown, app: string): value is SourceInstance {
  if (!isObject(value)) return false;
  const proxies = value.activeProxyIndexers;
  if (proxies !== undefined && (!Array.isArray(proxies) || !proxies.every((proxy) =>
    isObject(proxy) && typeof proxy.id === "string" && isDate(proxy.configuredAt)))) return false;
  const usingProwlarr = Array.isArray(proxies) && proxies.length > 0;
  return (
    (!usingProwlarr || app === "prowlarr") &&
    typeof value.location === "string" &&
    ["lastPreview", "configApply", "filesApply", "prowlarrReconcile", "shadowComparison"].every(
      (key) => key in value && activityOk(value[key])
    ) &&
    Array.isArray(value.openConflicts) &&
    value.openConflicts.every(
      (note) => isObject(note) && typeof note.area === "string" && typeof note.name === "string"
    ) &&
    Array.isArray(value.blockers) &&
    value.blockers.every((blocker) => isObject(blocker) && typeof blocker.code === "string") &&
    typeof value.ready === "boolean" &&
    typeof value.optedIn === "boolean" &&
    value.optedIn === (value.configApply !== null || usingProwlarr) &&
    // A ready instance cannot carry blockers: contradictory evidence is unreadable, not good.
    value.ready === (value.blockers.length === 0)
  );
}

/** The verdict the instances imply; a server verdict that disagrees is unreadable, never trusted. */
function expectedVerdict(instances: SourceInstance[]): SourceVerdict {
  if (instances.length === 0) return "not_started";
  const optedIn = instances.filter((instance) => instance.optedIn);
  if (optedIn.length === 0) return "optional";
  return optedIn.every((instance) => instance.ready) ? "ready" : "not_ready";
}

/** The verdict in plain words for the status chip; never the raw API value. */
export function verdictLabel(verdict: SourceVerdict): string {
  return t(`sourceReadiness.verdict.${verdict}`);
}

/** Reads the summary fail-closed: any unexpected shape throws, so nothing unknown renders as ready. */
export function parseSourceReadiness(value: unknown): SourceReadiness {
  if (
    !isObject(value) ||
    !isDate(value.generatedAt) ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.apps) ||
    !isObject(value.seerr) ||
    !isObject(value.seerr.personas)
  )
    throw new Error(t("sourceReadiness.invalid"));
  for (const app of value.apps) {
    if (
      !isObject(app) ||
      typeof app.app !== "string" ||
      !["ready", "not_ready", "not_started", "optional"].includes(app.verdict as string) ||
      (app.lastActivityAt !== null && !isDate(app.lastActivityAt)) ||
      app.downloadsChecked !== false ||
      !Array.isArray(app.instances) ||
      !app.instances.every((instance) => instanceOk(instance, String(app.app))) ||
      app.verdict !== expectedVerdict(app.instances as SourceInstance[])
    )
      throw new Error(t("sourceReadiness.invalid"));
  }
  for (const persona of Object.values(value.seerr.personas))
    if (!isObject(persona) || typeof persona.tokenIssued !== "boolean" || typeof persona.urlBase !== "string")
      throw new Error(t("sourceReadiness.invalid"));
  return value as unknown as SourceReadiness;
}

const CONDITION_IDS: readonly ConditionId[] = [
  "backup",
  "client_paths",
  "download_incidents",
  "source_apps",
  "connections",
  "conflicts",
  "takeover_mode",
];

/** Reads the checklist fail-closed; `ready` is recomputed and never trusted beyond the conditions. */
export function parseCutoverChecklist(value: unknown): CutoverChecklist {
  if (!isObject(value) || !isDate(value.generatedAt) || !Array.isArray(value.conditions))
    throw new Error(t("cutoverChecklist.invalid"));
  const conditions = value.conditions.map((condition) => {
    if (
      !isObject(condition) ||
      !CONDITION_IDS.includes(condition.id as ConditionId) ||
      !["pass", "fail", "unknown"].includes(condition.status as string) ||
      typeof condition.fixAt !== "string" ||
      !condition.fixAt.startsWith("/") ||
      !isObject(condition.detail)
    )
      throw new Error(t("cutoverChecklist.invalid"));
    return condition as unknown as ChecklistCondition;
  });
  const complete = CONDITION_IDS.every((id) => conditions.some((c) => c.id === id));
  return {
    generatedAt: value.generatedAt,
    conditions,
    ready: value.ready === true && complete && conditions.every((c) => c.status === "pass"),
  };
}

const age = (at: string | undefined, now: number) => (at ? formatRecent(at, now) : "—");

/** One open blocker in plain words. An unknown code still reads as a blocker, never as fine. */
export function blockerText(blocker: SourceBlocker, now: number = Date.now()): string {
  const vars = { age: age(blocker.at, now), count: blocker.count ?? 0 };
  switch (blocker.code) {
    case "config_apply_missing":
      return t("sourceReadiness.blocker.configMissing");
    case "config_apply_failed":
      return t("sourceReadiness.blocker.configFailed", vars);
    case "config_apply_stale":
      return t("sourceReadiness.blocker.configStale", vars);
    case "files_apply_missing":
      return t("sourceReadiness.blocker.filesMissing");
    case "files_apply_failed":
      return t("sourceReadiness.blocker.filesFailed", vars);
    case "files_apply_incomplete":
      return t("sourceReadiness.blocker.filesIncomplete", vars);
    case "files_apply_stale":
      return t("sourceReadiness.blocker.filesStale", vars);
    case "files_before_config":
      return t("sourceReadiness.blocker.filesBeforeConfig");
    case "report_malformed":
      return t("sourceReadiness.blocker.malformed", vars);
    case "prowlarr_reconcile_missing":
      return t("sourceReadiness.blocker.prowlarrMissing");
    case "mylar_issues_incomplete":
      return t("sourceReadiness.blocker.mylarIssues", vars);
    case "mylar_files_missing":
      return t("sourceReadiness.blocker.mylarFiles", vars);
    case "prowlarr_indexers_missing":
      return t("sourceReadiness.blocker.prowlarrIndexers", vars);
    default:
      return t("sourceReadiness.blocker.unknown", { code: blocker.code });
  }
}

/** Everything still missing for one app, instance by instance; a never-run app says so. */
export function missingItems(app: SourceApp, now: number = Date.now()): string[] {
  if (app.instances.length === 0) return [t("sourceReadiness.neverRun")];
  if (app.verdict === "optional") return [t("sourceReadiness.optional")];
  const prefix = (location: string, text: string) =>
    app.instances.length > 1 ? `${location}: ${text}` : text;
  // Previewed-only instances are not part of the cutover, so their gaps are not "missing".
  return app.instances.filter((instance) => instance.optedIn).flatMap((instance) => [
    ...instance.blockers.map((blocker) => prefix(instance.location, blockerText(blocker, now))),
    ...instance.openConflicts.map((note) =>
      prefix(instance.location, t("sourceReadiness.openConflict", { name: note.name }))
    ),
  ]);
}

/** "Last activity 3 days ago", or "Never run". Stale data always says how old it is. */
export function lastActivityText(app: SourceApp, now: number = Date.now()): string {
  return app.lastActivityAt
    ? t("sourceReadiness.lastActivity", { age: formatRecent(app.lastActivityAt, now) })
    : t("sourceReadiness.noActivity");
}

/** The latest step of each kind with its age and its key counts, newest data first per kind. */
export function activityLines(instance: SourceInstance, now: number = Date.now()): string[] {
  const lines: string[] = [];
  const c = (activity: SourceActivity, key: string) => activity.counts[key] ?? 0;
  if (instance.lastPreview)
    lines.push(
      t("sourceReadiness.activity.preview", {
        age: formatRecent(instance.lastPreview.at, now),
        items: c(instance.lastPreview, "items"),
        conflicts: c(instance.lastPreview, "conflicts"),
      })
    );
  if (instance.configApply)
    lines.push(
      t("sourceReadiness.activity.config", {
        age: formatRecent(instance.configApply.at, now),
        created: c(instance.configApply, "created"),
        failed: c(instance.configApply, "failed"),
      })
    );
  if (instance.filesApply) {
    lines.push(
      t("sourceReadiness.activity.files", {
        age: formatRecent(instance.filesApply.at, now),
        verified: c(instance.filesApply, "verified"),
        missing: c(instance.filesApply, "missingOnDisk"),
      })
    );
    const { sonarrRetained, sonarrHeld } = instance.filesApply.counts;
    if (sonarrRetained !== undefined && sonarrHeld !== undefined) {
      lines.push(t("sourceReadiness.activity.sonarrLinks", { retained: sonarrRetained, held: sonarrHeld }));
    }
  }
  if (instance.prowlarrReconcile)
    lines.push(
      t("sourceReadiness.activity.prowlarr", {
        age: formatRecent(instance.prowlarrReconcile.at, now),
        matched: c(instance.prowlarrReconcile, "matched"),
        missing: c(instance.prowlarrReconcile, "missingInMediarr"),
      })
    );
  if (instance.activeProxyIndexers?.length)
    lines.push(t("sourceReadiness.activity.activeProwlarr", { count: instance.activeProxyIndexers.length }));
  if (instance.shadowComparison)
    lines.push(
      t("sourceReadiness.activity.shadow", {
        age: formatRecent(instance.shadowComparison.at, now),
        same: c(instance.shadowComparison, "same_release"),
        different: c(instance.shadowComparison, "different_release"),
      })
    );
  return lines;
}

/** Takeover stage names in the interface language; an unexpected stage shows as its token. */
export function modeLabel(mode: string): string {
  switch (mode) {
    case "observe":
      return t("cutoverChecklist.mode.observe");
    case "shadow":
      return t("cutoverChecklist.mode.shadow");
    case "partial":
      return t("cutoverChecklist.mode.partial");
    case "full":
      return t("cutoverChecklist.mode.full");
    case "unmanaged":
      return t("cutoverChecklist.mode.unmanaged");
    default:
      return mode;
  }
}

/** Donor app names read as brand names ("Radarr"), never as translated words. */
const brandName = (app: string) => app.charAt(0).toUpperCase() + app.slice(1);

const detailNumber = (detail: Record<string, unknown>, key: string): number =>
  typeof detail[key] === "number" ? (detail[key] as number) : 0;

/** The condition's name and a plain explanation of its current state. */
export function conditionText(
  condition: ChecklistCondition,
  now: number = Date.now()
): { title: string; detail: string } {
  const d = condition.detail;
  switch (condition.id) {
    case "backup": {
      const newest = isDate(d.newestAt) ? formatRecent(d.newestAt, now) : null;
      const drilled = isDate(d.restorableAt) ? formatRecent(d.restorableAt, now) : null;
      return {
        title: t("cutoverChecklist.backup"),
        detail: !newest
          ? t("cutoverChecklist.backup.none")
          : d.drillFailed === true
            ? t("cutoverChecklist.backup.drillFailed", { newest })
            : !drilled
              ? t("cutoverChecklist.backup.noDrill", { newest })
              : d.stale === true
                ? t("cutoverChecklist.backup.stale", { newest })
                : t("cutoverChecklist.backup.ok", { newest, drilled }),
      };
    }
    case "download_incidents":
      return {
        title: t("cutoverChecklist.incidents"),
        detail: condition.status === "pass"
          ? t("cutoverChecklist.incidents.ok")
          : condition.status === "unknown"
            ? t("cutoverChecklist.incidents.unknown")
            : t("cutoverChecklist.incidents.review", {
                incidents: detailNumber(d, "criticalIncidents"),
                transfers: detailNumber(d, "unreconciledGrabs"),
              }),
      };
    case "client_paths": {
      const clients = Array.isArray(d.clients)
        ? (d.clients as { name?: unknown; verdict?: unknown }[])
        : [];
      const bad = clients.filter((client) => client.verdict !== "ok");
      return {
        title: t("cutoverChecklist.clientPaths"),
        detail:
          clients.length === 0
            ? t("cutoverChecklist.clientPaths.none")
            : bad.length === 0 && condition.status === "pass"
              ? t("cutoverChecklist.clientPaths.ok", { count: clients.length })
              : t("cutoverChecklist.clientPaths.bad", {
                  names: bad.map((client) => String(client.name ?? "")).join(", "),
                }),
      };
    }
    case "source_apps": {
      const apps = Array.isArray(d.apps) ? (d.apps as { app?: unknown; verdict?: unknown }[]) : [];
      const notReady = apps.filter((app) => app.verdict !== "ready");
      const unused = [d.notStarted, d.optional].flatMap((list) => (Array.isArray(list) ? list.map(String) : []));
      const base =
        apps.length === 0
          ? t("cutoverChecklist.sourceApps.none")
          : notReady.length > 0
            ? t("cutoverChecklist.sourceApps.bad", {
                names: notReady.map((app) => String(app.app ?? "")).join(", "),
              })
            : t("cutoverChecklist.sourceApps.ok", { count: apps.length });
      return {
        title: t("cutoverChecklist.sourceApps"),
        detail:
          unused.length > 0
            ? `${base} ${t("cutoverChecklist.sourceApps.unused", { names: unused.join(", ") })}`
            : base,
      };
    }
    case "connections": {
      const servers = Array.isArray(d.mediaServers)
        ? (d.mediaServers as { app?: unknown; name?: unknown; replaced?: unknown }[]) : [];
      const others = Array.isArray(d.otherConnections)
        ? (d.otherConnections as { app?: unknown; name?: unknown }[]) : [];
      const unchecked = Array.isArray(d.notChecked) ? (d.notChecked as { app?: unknown }[]) : [];
      const label = (row: { app?: unknown; name?: unknown }) => `${brandName(String(row.app ?? ""))}: ${String(row.name ?? "")}`;
      const missing = servers.filter((server) => server.replaced !== true);
      const parts = [
        missing.length > 0
          ? t("cutoverChecklist.connections.missing", { names: missing.map(label).join(", ") })
          : unchecked.length > 0
            ? t("cutoverChecklist.connections.unchecked", {
                names: [...new Set(unchecked.map((row) => brandName(String(row.app ?? ""))))].join(", "),
              })
            : servers.length > 0
              ? t("cutoverChecklist.connections.ok", { count: servers.length })
              : t("cutoverChecklist.connections.none"),
      ];
      if (others.length > 0)
        parts.push(t("cutoverChecklist.connections.others", { names: others.map(label).join(", ") }));
      return { title: t("cutoverChecklist.connections"), detail: parts.join(" ") };
    }
    case "conflicts":
      return {
        title: t("cutoverChecklist.conflicts"),
        detail:
          detailNumber(d, "previews") === 0
            ? t("cutoverChecklist.conflicts.noPreview")
            : detailNumber(d, "open") > 0
              ? t("cutoverChecklist.conflicts.open", { count: detailNumber(d, "open") })
              : t("cutoverChecklist.conflicts.ok"),
      };
    case "takeover_mode":
      return {
        title: t("cutoverChecklist.takeover"),
        detail:
          typeof d.mode !== "string"
            ? t("cutoverChecklist.takeover.unknown")
            : condition.status === "pass"
              ? d.mode === "full"
                ? t("cutoverChecklist.takeover.full")
                : t("cutoverChecklist.takeover.ok", { mode: modeLabel(d.mode) })
              : t("cutoverChecklist.takeover.bad", { mode: modeLabel(d.mode) }),
      };
  }
}
