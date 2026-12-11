import { constants } from "node:fs";
import { access, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import { storageReserveBytes } from "./storageBudget.js";

/**
 * FE077: one report after each start — paths, write access, free space, clock, DNS and database.
 * Every probe is read-only (stat, access, statfs, a name lookup of hosts the operator already
 * configured, `select`), so it is safe under Observe. Results are structured; the UI words them.
 */

export type SelfTestStatus = "ok" | "warning" | "failed" | "unknown";

export interface SelfTestCheck {
  id: "database" | "paths" | "writable" | "free-space" | "clock" | "dns";
  status: SelfTestStatus;
  /** short machine facts the UI turns into a sentence */
  facts: Record<string, string | number | boolean | null>;
  /** root paths, hostnames or messages that need attention (bounded) */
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

export interface SelfTestDeps {
  db: Db;
  roots: RegisteredRoot[];
  dataDir: string;
  /** configured hosts (indexers, download clients, integrations); only names are looked up */
  hosts: string[];
  trigger: "startup" | "manual";
  now?: () => Date;
  statPath?: (path: string) => Promise<unknown>;
  canWrite?: (path: string) => Promise<boolean>;
  freeSpace?: (path: string) => Promise<{ total: number; free: number } | null>;
  resolve?: (host: string) => Promise<boolean>;
}

const worst = (statuses: SelfTestStatus[]): SelfTestStatus =>
  statuses.includes("failed") ? "failed" : statuses.includes("warning") ? "warning" : statuses.every((s) => s === "unknown") && statuses.length ? "unknown" : "ok";

/** Hostnames worth a DNS lookup: no IP literals, no localhost, de-duplicated, at most 10. */
export function lookupHosts(raw: readonly (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const value of raw) {
    if (!value) continue;
    let host = value.trim();
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) host = new URL(host).hostname;
    } catch {
      continue;
    }
    host = host.replace(/^\[|\]$/g, "").replace(/:\d+$/, "").toLowerCase();
    if (!host || isIP(host) || host === "localhost" || host.endsWith(".localhost") || !/^[a-z0-9.-]+$/.test(host)) continue;
    out.add(host);
    if (out.size >= 10) break;
  }
  return [...out];
}

/** Clock skew classification: under 30 s fine, under 5 min a warning, beyond that failed. */
export function clockStatus(skewMs: number | null): SelfTestStatus {
  if (skewMs === null) return "unknown";
  const abs = Math.abs(skewMs);
  return abs < 30_000 ? "ok" : abs < 300_000 ? "warning" : "failed";
}

const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T) =>
  Promise.race([promise, new Promise<T>((done) => setTimeout(() => done(fallback), ms))]);

export async function runSelfTest(deps: SelfTestDeps): Promise<SelfTestReport> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const statPath = deps.statPath ?? ((path: string) => stat(path));
  const canWrite =
    deps.canWrite ??
    ((path: string) =>
      access(path, constants.W_OK)
        .then(() => true)
        .catch(() => false));
  const freeSpace =
    deps.freeSpace ??
    ((path: string) =>
      statfs(path)
        .then((fs) => ({ total: Number(fs.blocks) * Number(fs.bsize), free: Number(fs.bavail) * Number(fs.bsize) }))
        .catch(() => null));
  const resolve =
    deps.resolve ??
    ((host: string) =>
      withTimeout(
        lookup(host)
          .then(() => true)
          .catch(() => false),
        3000,
        false
      ));
  const checks: SelfTestCheck[] = [];

  // database: a round trip, and the server clock when the database has one
  let dbClock: number | null = null;
  try {
    const started = Date.now();
    if (isPostgresDb(deps.db)) {
      const row = (await sql<{ now: string | Date }>`select now() as now`.execute(deps.db)).rows[0];
      const finished = Date.now();
      const serverMs = row ? new Date(row.now).getTime() : NaN;
      if (Number.isFinite(serverMs)) dbClock = serverMs - (started + finished) / 2;
    } else await sql`select 1`.execute(deps.db);
    checks.push({ id: "database", status: "ok", facts: { latencyMs: Date.now() - started, postgres: isPostgresDb(deps.db) }, items: [] });
  } catch {
    checks.push({ id: "database", status: "failed", facts: { postgres: isPostgresDb(deps.db) }, items: [] });
  }

  // paths: every registered root exists. A domain without its own mount falls back to a folder
  // inside the data directory, which Mediarr creates on first use; one that was never created is
  // not a missing mount, so it is counted apart and left out of the remaining checks.
  const pathItems: SelfTestCheck["items"] = [];
  const roots: RegisteredRoot[] = [];
  let notCreated = 0;
  for (const root of deps.roots) {
    const exists = await statPath(root.path).then(() => true, () => false);
    if (!exists && isInside(deps.dataDir, root.path)) {
      notCreated++;
      continue;
    }
    roots.push(root);
    pathItems.push({ rootId: root.id, label: root.path, status: exists ? "ok" : "failed" });
  }
  checks.push({
    id: "paths",
    status: pathItems.length ? worst(pathItems.map((item) => item.status)) : "unknown",
    facts: { roots: pathItems.length, missing: pathItems.filter((item) => item.status === "failed").length, notCreated },
    items: pathItems.filter((item) => item.status !== "ok"),
  });

  // write access: the data directory and roots registered as writable (read-only mounts are expected)
  const writeItems: SelfTestCheck["items"] = [];
  writeItems.push({ label: "data", status: (await canWrite(deps.dataDir)) ? "ok" : "failed" });
  for (const root of roots.filter((entry) => entry.writable))
    writeItems.push({ rootId: root.id, label: root.path, status: (await canWrite(root.path)) ? "ok" : "failed" });
  checks.push({
    id: "writable",
    status: worst(writeItems.map((item) => item.status)),
    facts: {
      checked: writeItems.length,
      readOnlyRoots: roots.filter((entry) => !entry.writable).length,
      failing: writeItems.filter((item) => item.status === "failed").length,
    },
    items: writeItems.filter((item) => item.status !== "ok"),
  });

  // free space: below the storage reserve is a warning, under 1% failed
  const spaceItems: SelfTestCheck["items"] = [];
  let lowest: number | null = null;
  for (const root of roots.filter((entry) => entry.kind === "library" || entry.kind === "downloads")) {
    const space = await freeSpace(root.path);
    if (!space || space.total <= 0) {
      spaceItems.push({ rootId: root.id, label: root.path, status: "unknown" });
      continue;
    }
    const share = space.free / space.total;
    lowest = lowest === null ? share : Math.min(lowest, share);
    const status: SelfTestStatus = share < 0.01 ? "failed" : space.free < storageReserveBytes(space.total) ? "warning" : "ok";
    spaceItems.push({ rootId: root.id, label: `${root.path} (${Math.round(share * 1000) / 10}%)`, status });
  }
  checks.push({
    id: "free-space",
    status: spaceItems.length ? worst(spaceItems.map((item) => item.status)) : "unknown",
    facts: { lowestFreePercent: lowest === null ? null : Math.round(lowest * 1000) / 10 },
    items: spaceItems.filter((item) => item.status !== "ok"),
  });

  // clock: only measurable against a database server clock (PostgreSQL)
  checks.push({
    id: "clock",
    status: clockStatus(dbClock),
    facts: { skewSeconds: dbClock === null ? null : Math.round(dbClock / 100) / 10 },
    items: [],
  });

  // DNS: the names of hosts the operator configured
  const dnsItems: SelfTestCheck["items"] = [];
  for (const host of deps.hosts) dnsItems.push({ label: host, status: (await resolve(host)) ? "ok" : "failed" });
  checks.push({
    id: "dns",
    status: dnsItems.length ? (dnsItems.every((item) => item.status === "failed") ? "failed" : dnsItems.some((item) => item.status === "failed") ? "warning" : "ok") : "unknown",
    facts: { hosts: dnsItems.length, failing: dnsItems.filter((item) => item.status === "failed").length },
    items: dnsItems.filter((item) => item.status !== "ok"),
  });

  return {
    version: 1,
    startedAt,
    finishedAt: now().toISOString(),
    trigger: deps.trigger,
    status: worst(checks.map((check) => check.status).filter((status) => status !== "unknown")),
    checks,
  };
}

/** Hosts from configured indexers, download clients and integrations (settings JSON `url` only). */
export async function configuredHosts(db: Db): Promise<string[]> {
  const indexers = await db.selectFrom("indexers").select("url").where("enabled", "=", 1).execute();
  const clients = await db.selectFrom("download_clients").select("host").where("enabled", "=", 1).execute();
  const integrations = await db.selectFrom("integrations").select("settings").where("enabled", "=", 1).execute();
  const urls = integrations.map((row) => {
    try {
      const value = JSON.parse(row.settings) as { url?: unknown; baseUrl?: unknown };
      return typeof value.url === "string" ? value.url : typeof value.baseUrl === "string" ? value.baseUrl : null;
    } catch {
      return null;
    }
  });
  return lookupHosts([...indexers.map((row) => row.url), ...clients.map((row) => row.host), ...urls]);
}

/** True when `target` lies strictly inside `dir` (POSIX or Windows separators). */
function isInside(dir: string, target: string): boolean {
  const relative = path.relative(path.resolve(dir), path.resolve(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
