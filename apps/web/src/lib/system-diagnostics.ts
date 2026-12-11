import { t, type MessageKey } from "../i18n/messages.js";

/** FE075 / FE077: shapes of `/system/self-test` and `/system/health-history` and their wording. */

export type SelfTestStatus = "ok" | "warning" | "failed" | "unknown";
export type SelfTestCheckId = "database" | "paths" | "writable" | "free-space" | "clock" | "dns";

export interface SelfTestCheck {
  id: SelfTestCheckId;
  status: SelfTestStatus;
  facts: Record<string, string | number | boolean | null>;
  items: { rootId?: string; label: string; status: SelfTestStatus }[];
}

export interface SelfTestReport {
  version: 1;
  startedAt: string;
  finishedAt: string;
  trigger: "startup" | "manual";
  status: SelfTestStatus;
  checks: SelfTestCheck[];
}

export type DayState = "ok" | "mixed" | "failed" | "none";

export interface HealthHistory {
  version: 1;
  days: number;
  connections: {
    kind: "download-client" | "integration" | "metadata";
    id: string;
    name: string;
    days: { day: string; okHours: number; failedHours: number; state: DayState }[];
  }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const STATUSES = new Set(["ok", "warning", "failed", "unknown"]);

export function readSelfTest(value: unknown): SelfTestReport {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.checks) || !STATUSES.has(String(value.status)))
    throw new Error(t("selfTest.invalid"));
  for (const check of value.checks)
    if (!isRecord(check) || typeof check.id !== "string" || !STATUSES.has(String(check.status)) || !isRecord(check.facts) || !Array.isArray(check.items))
      throw new Error(t("selfTest.invalid"));
  return value as unknown as SelfTestReport;
}

export function readHealthHistory(value: unknown): HealthHistory {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.connections)) throw new Error(t("healthHistory.invalid"));
  for (const connection of value.connections)
    if (!isRecord(connection) || typeof connection.name !== "string" || !Array.isArray(connection.days))
      throw new Error(t("healthHistory.invalid"));
  return value as unknown as HealthHistory;
}

const CHECK_TITLE: Record<SelfTestCheckId, MessageKey> = {
  database: "selfTest.check.database",
  paths: "selfTest.check.paths",
  writable: "selfTest.check.writable",
  "free-space": "selfTest.check.freeSpace",
  clock: "selfTest.check.clock",
  dns: "selfTest.check.dns",
};

export const checkTitle = (id: SelfTestCheckId) => (CHECK_TITLE[id] ? t(CHECK_TITLE[id]) : id);

const num = (value: unknown) => (typeof value === "number" ? value : 0);

/** One plain sentence per check from its facts. */
export function checkSentence(check: SelfTestCheck): string {
  const f = check.facts;
  switch (check.id) {
    case "database":
      return check.status === "failed" ? t("selfTest.database.failed") : t("selfTest.database.ok", { ms: num(f.latencyMs) });
    case "paths":
      return check.status === "unknown"
        ? t("selfTest.paths.none")
        : num(f.missing) > 0
          ? t("selfTest.paths.missing", { missing: num(f.missing), roots: num(f.roots) })
          : t("selfTest.paths.ok", { roots: num(f.roots) });
    case "writable":
      return num(f.failing) > 0
        ? t("selfTest.writable.failed", { failing: num(f.failing), checked: num(f.checked) })
        : t("selfTest.writable.ok", { checked: num(f.checked), readOnly: num(f.readOnlyRoots) });
    case "free-space":
      return f.lowestFreePercent === null || f.lowestFreePercent === undefined
        ? t("selfTest.space.unknown")
        : t(check.status === "ok" ? "selfTest.space.ok" : "selfTest.space.low", { percent: num(f.lowestFreePercent) });
    case "clock":
      return f.skewSeconds === null || f.skewSeconds === undefined
        ? t("selfTest.clock.unknown")
        : t(check.status === "ok" ? "selfTest.clock.ok" : "selfTest.clock.skew", { seconds: num(f.skewSeconds) });
    case "dns":
      return num(f.hosts) === 0
        ? t("selfTest.dns.none")
        : num(f.failing) > 0
          ? t("selfTest.dns.failed", { failing: num(f.failing), hosts: num(f.hosts) })
          : t("selfTest.dns.ok", { hosts: num(f.hosts) });
    default:
      return "";
  }
}

/** FE075: a one-line summary of the strip ("3 days with failures, 2 without checks"). */
export function historySummary(days: HealthHistory["connections"][number]["days"]): {
  failedDays: number;
  mixedDays: number;
  silentDays: number;
  okDays: number;
} {
  return {
    failedDays: days.filter((day) => day.state === "failed").length,
    mixedDays: days.filter((day) => day.state === "mixed").length,
    silentDays: days.filter((day) => day.state === "none").length,
    okDays: days.filter((day) => day.state === "ok").length,
  };
}

/** FE075: a connection with any failing hour in the window is shown first. */
export function sortConnections(connections: HealthHistory["connections"]) {
  const score = (entry: HealthHistory["connections"][number]) => {
    const summary = historySummary(entry.days);
    return summary.failedDays * 2 + summary.mixedDays;
  };
  return [...connections].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
}
