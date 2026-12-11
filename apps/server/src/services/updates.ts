import { statfsSync } from "node:fs";
import { readRevisionHistory, type RevisionEntry } from "./revisionHistory.js";
import type { AppConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { migrations, nowIso } from "@mediarr/database";
import type { SafeHttpClient } from "@mediarr/networking";
import { MEDIARR_VERSION } from "../routes/system.js";
import { listBackups } from "./backup.js";

/**
 * Update / Release Center (§21–§25).
 *
 * Mediarr does NOT update itself. It has no access to the Docker socket, no self-replacing binary
 * and no privileged helper — an application that can replace its own image can be made to replace it
 * with something else, and the blast radius of that bug is the whole host. What it does instead is
 * the part an operator cannot do from the outside: say exactly what is running, what a release would
 * change, and whether THIS instance is in a state where taking it is safe.
 *
 * Readiness is therefore evidence, not advice. Every check reads real state — the backup on disk,
 * the file operations mid-flight, the schema the release expects — and a BLOCKED verdict names the
 * one thing that would go wrong. The operator still performs the update with their own deployment
 * mechanism; the answer to "how" is instructions, never an action button that lies about what it can
 * reach.
 */

export type ReleaseChannel = "stable" | "beta" | "dev";
export const RELEASE_CHANNELS: ReleaseChannel[] = ["stable", "beta", "dev"];

export type ReadinessLevel = "READY" | "WARNING" | "BLOCKED";

export interface ReadinessCheck {
  id: string;
  level: ReadinessLevel;
  title: string;
  /** what was actually observed — a verdict without evidence is an opinion */
  detail: string;
  /** what the operator can do about it, when there is something */
  remedy?: string;
}

export interface ReleaseInfo {
  version: string;
  channel: ReleaseChannel;
  publishedAt: string | null;
  notes: string | null;
  /** schema migrations this release adds on top of the running one */
  newMigrations: number;
  /** an upgrade this release refuses to perform directly */
  minimumVersion: string | null;
  breaking: boolean;
  /** image digest / checksum, when the source publishes one */
  digest: string | null;
  /**
   * ST111: the exact container image reference (registry/name:tag or @sha256) when the release
   * source publishes one. Never derived: without it the UI shows generic steps only.
   */
  image?: string | null;
}

/** ST112: the way back — the newest backup taken while an earlier version was running. */
export interface RollbackInfo {
  previousVersion: string;
  backupName: string;
  backupCreatedAt: string;
  backupSchemaVersion: string;
}

/** A conservative OCI reference check, so a manifest cannot smuggle shell syntax into a copyable command. */
const IMAGE_REF = /^[a-z0-9][a-z0-9._\-/:]{0,254}(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

export function safeImageReference(value: unknown): string | null {
  return typeof value === "string" && IMAGE_REF.test(value) && !value.includes("..") ? value : null;
}

/** ST112: the newest backup made by a version other than the running one. */
export function rollbackFrom(
  backups: readonly { name: string; appVersion: string; createdAt: string; schemaVersion: string }[],
  currentVersion: string
): RollbackInfo | null {
  const previous = [...backups]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .find((backup) => backup.appVersion && backup.appVersion !== currentVersion);
  return previous
    ? {
        previousVersion: previous.appVersion,
        backupName: previous.name,
        backupCreatedAt: previous.createdAt,
        backupSchemaVersion: previous.schemaVersion,
      }
    : null;
}

/**
 * ST112: prefer the recorded revision history (services/revisionHistory.ts). Development builds all
 * carry the same version string, so the backup's appVersion cannot tell revisions apart; the history
 * names the previous revision and the backup made before the running one migrated the database.
 */
export function rollbackFromHistory(
  history: readonly RevisionEntry[],
  backups: readonly { name: string; createdAt: string; schemaVersion: string }[]
): RollbackInfo | null {
  const [current, previous] = history;
  if (!current || !previous) return null;
  const label = previous.version && previous.version !== current.version ? previous.version : previous.revision.slice(0, 8);
  const sorted = [...backups].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const backup = current.preMigrationBackup
    ? sorted.find((entry) => entry.name === current.preMigrationBackup)
    : sorted[0];
  if (!backup) return null;
  return { previousVersion: label, backupName: backup.name, backupCreatedAt: backup.createdAt, backupSchemaVersion: backup.schemaVersion };
}

export interface UpdateStatus {
  current: {
    version: string;
    schemaVersion: string;
    channel: ReleaseChannel;
    appliedMigrations: number;
  };
  /** null when no update source is configured — which is the default and not a failure */
  available: ReleaseInfo | null;
  updateSourceConfigured: boolean;
  /** ST110: a daily scheduled check is enabled (only acts when a source is configured) */
  autoCheck: boolean;
  /** ST112: the previous version and the backup that belongs to it, when one exists */
  rollback: RollbackInfo | null;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  readiness: {
    level: ReadinessLevel;
    checks: ReadinessCheck[];
  };
  /**
   * How to actually apply an update on this deployment. Mediarr states the steps; it does not run
   * them, and it says so rather than presenting a button that cannot work.
   */
  applyGuidance: {
    selfUpdateSupported: false;
    reason: string;
    steps: string[];
  };
}

const SETTING_CHANNEL = "release.channel";
const SETTING_SOURCE = "release.manifestUrl";
const SETTING_LAST_CHECK = "release.lastCheckedAt";
const SETTING_LAST_ERROR = "release.lastCheckError";
const SETTING_CACHED = "release.cachedManifest";
export const SETTING_AUTO_CHECK = "release.autoCheck";

export async function readAutoCheck(db: Db): Promise<boolean> {
  return (await setting(db, SETTING_AUTO_CHECK)) === "true";
}

async function setting(db: Db, key: string): Promise<string | null> {
  const row = await db
    .selectFrom("app_settings")
    .select(["value"])
    .where("key", "=", key)
    .executeTakeFirst();
  return row?.value ?? null;
}

export async function putSetting(db: Db, key: string, value: string | null): Promise<void> {
  if (value === null) {
    await db.deleteFrom("app_settings").where("key", "=", key).execute();
    return;
  }
  await db
    .insertInto("app_settings")
    .values({ key, value, updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
    .execute();
}

export async function getChannel(db: Db): Promise<ReleaseChannel> {
  const raw = await setting(db, SETTING_CHANNEL);
  return RELEASE_CHANNELS.includes(raw as ReleaseChannel) ? (raw as ReleaseChannel) : "stable";
}

/** Semantic-ish comparison good enough for `x.y.z` plus an optional pre-release suffix. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map((p) => Number.parseInt(p, 10) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * The manifest a release source publishes. Nothing here is invented at runtime: an unknown or
 * malformed manifest is reported as a check error rather than guessed at, because a wrong answer
 * about what an update contains is worse than no answer.
 */
interface RawManifest {
  channel?: string;
  releases?: {
    version?: string;
    channel?: string;
    publishedAt?: string;
    notes?: string;
    schemaVersion?: string;
    minimumVersion?: string;
    breaking?: boolean;
    digest?: string;
    image?: string;
  }[];
}

export async function fetchAvailableRelease(
  db: Db,
  http: SafeHttpClient
): Promise<{ release: ReleaseInfo | null; error: string | null }> {
  const url = await setting(db, SETTING_SOURCE);
  if (!url) return { release: null, error: null };
  const channel = await getChannel(db);
  try {
    const res = await http.request(url, { method: "GET" });
    const manifest = res.json() as RawManifest;
    const candidates = (manifest.releases ?? []).filter(
      (r) => typeof r.version === "string" && (r.channel ?? channel) === channel
    ) as (RawManifest["releases"] & object)[number][];
    const newest = candidates
      .slice()
      .sort((a, b) => compareVersions(String(a.version), String(b.version)))
      .at(-1);
    if (!newest || compareVersions(String(newest.version), MEDIARR_VERSION) <= 0) {
      await putSetting(db, SETTING_LAST_CHECK, nowIso());
      await putSetting(db, SETTING_LAST_ERROR, null);
      return { release: null, error: null };
    }
    const applied = Object.keys(migrations).sort();
    const release: ReleaseInfo = {
      version: String(newest.version),
      channel,
      publishedAt: newest.publishedAt ?? null,
      notes: newest.notes ?? null,
      // How many schema migrations the release adds on top of what is applied here. It is the number
      // that decides whether a backup is optional or mandatory.
      newMigrations:
        typeof newest.schemaVersion === "string"
          ? Math.max(0, countAfter(applied, newest.schemaVersion))
          : 0,
      minimumVersion: newest.minimumVersion ?? null,
      breaking: newest.breaking === true,
      digest: newest.digest ?? null,
      image: safeImageReference(newest.image),
    };
    await putSetting(db, SETTING_CACHED, JSON.stringify(release));
    await putSetting(db, SETTING_LAST_CHECK, nowIso());
    await putSetting(db, SETTING_LAST_ERROR, null);
    return { release, error: null };
  } catch (err) {
    const message = (err as Error).message;
    await putSetting(db, SETTING_LAST_CHECK, nowIso());
    await putSetting(db, SETTING_LAST_ERROR, message);
    // A failed check must not erase what was last known — "cannot reach the source" and "there is no
    // update" are different answers and the UI must be able to tell them apart.
    const cached = await setting(db, SETTING_CACHED);
    return {
      release: cached ? (JSON.parse(cached) as ReleaseInfo) : null,
      error: message,
    };
  }
}

/** How many migration ids in the target schema come after the newest one applied here. */
function countAfter(applied: string[], targetSchemaVersion: string): number {
  const newestApplied = applied.at(-1) ?? "";
  return compareIds(targetSchemaVersion, newestApplied) > 0 ? 1 : 0;
}

function compareIds(a: string, b: string): number {
  return a === b ? 0 : a > b ? 1 : -1;
}

/**
 * Evaluate whether THIS instance can safely take an update right now.
 *
 * The ordering matters: BLOCKED means "doing this now can lose data or leave the instance
 * unstartable", WARNING means "you will be surprised", READY means neither applies. A check never
 * blocks on something the operator cannot see or fix.
 */
export async function evaluateReadiness(
  db: Db,
  config: Pick<AppConfig, "dataDir">,
  release: ReleaseInfo | null
): Promise<{ level: ReadinessLevel; checks: ReadinessCheck[] }> {
  const checks: ReadinessCheck[] = [];

  // ---- backup: the only thing standing between a bad migration and a lost library ----
  const backups = listBackups(config);
  const newest = backups[0];
  const needsSchemaChange = (release?.newMigrations ?? 0) > 0;
  if (!newest) {
    checks.push({
      id: "backup",
      level: needsSchemaChange ? "BLOCKED" : "WARNING",
      title: "No backup exists",
      detail: needsSchemaChange
        ? "This release changes the database schema and there is no backup to restore from if the migration fails."
        : "No backup has been taken. An update does not usually need one, but a failed start would leave nothing to fall back on.",
      remedy: "Run a backup from System → Backup / Restore before updating.",
    });
  } else {
    const ageHours = (Date.now() - new Date(newest.createdAt).getTime()) / 3_600_000;
    const stale = ageHours > 24 * 7;
    checks.push({
      id: "backup",
      level: stale && needsSchemaChange ? "WARNING" : "READY",
      title: stale ? "Most recent backup is old" : "Recent backup available",
      detail: `${newest.name} · schema ${newest.schemaVersion} · ${Math.round(ageHours)}h old`,
      ...(stale ? { remedy: "Take a fresh backup so a restore would not lose recent changes." } : {}),
    });
  }

  // ---- file operations mid-flight: restarting mid-move is how libraries get damaged ----
  const inFlight = await db
    .selectFrom("file_operations")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("state", "in", ["in_progress", "pending"])
    .executeTakeFirst()
    .catch(() => ({ n: 0 }));
  const inFlightCount = Number(inFlight?.n ?? 0);
  checks.push({
    id: "file-operations",
    level: inFlightCount > 0 ? "BLOCKED" : "READY",
    title: inFlightCount > 0 ? "File operations are in flight" : "No file operations in flight",
    detail:
      inFlightCount > 0
        ? `${inFlightCount} journalled file operation(s) have not finished. Restarting now interrupts a move or hardlink mid-way.`
        : "The file operation journal is idle, so a restart cannot interrupt a move.",
    ...(inFlightCount > 0
      ? { remedy: "Wait for the current import to finish, or pause the runtime and let it drain." }
      : {}),
  });

  // ---- active downloads: not dangerous, but the operator should not be surprised ----
  const running = await db
    .selectFrom("jobs")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("status", "=", "running")
    .executeTakeFirst()
    .catch(() => ({ n: 0 }));
  const runningJobs = Number(running?.n ?? 0);
  if (runningJobs > 0) {
    checks.push({
      id: "running-jobs",
      level: "WARNING",
      title: "Jobs are running",
      detail: `${runningJobs} job(s) are running and will be interrupted by a restart. They are journalled and will resume, but anything in progress restarts from its last checkpoint.`,
    });
  }

  // ---- minimum version: the release itself refuses some upgrades ----
  if (release?.minimumVersion && compareVersions(MEDIARR_VERSION, release.minimumVersion) < 0) {
    checks.push({
      id: "minimum-version",
      level: "BLOCKED",
      title: "Intermediate upgrade required",
      detail: `${release.version} requires at least ${release.minimumVersion}; this instance runs ${MEDIARR_VERSION}.`,
      remedy: `Update to ${release.minimumVersion} first, then to ${release.version}.`,
    });
  }

  if (release?.breaking) {
    checks.push({
      id: "breaking",
      level: "WARNING",
      title: "Release contains breaking changes",
      detail: "The release notes flag changes that need attention before or after the update.",
      remedy: "Read the release notes before applying.",
    });
  }

  // ---- runtime mode: an update taken during Safe/Drain hides its own effects ----
  const mode = await setting(db, "runtime.mode");
  if (mode && mode !== "normal") {
    checks.push({
      id: "runtime-mode",
      level: "WARNING",
      title: `Runtime is in ${mode} mode`,
      detail:
        "The instance is not operating normally, so post-update verification will not exercise the paths an update is most likely to break.",
    });
  }

  // ---- open critical attention: fixing a known fault first makes the update diagnosable ----
  const critical = await db
    .selectFrom("attention_incidents")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("state", "=", "open")
    .where("severity", "=", "critical")
    .executeTakeFirst()
    .catch(() => ({ n: 0 }));
  const criticalCount = Number(critical?.n ?? 0);
  if (criticalCount > 0) {
    checks.push({
      id: "attention",
      level: "WARNING",
      title: "Unresolved critical incidents",
      detail: `${criticalCount} critical item(s) are open. Updating on top of a known fault makes it much harder to tell what the update broke.`,
      remedy: "Clear or acknowledge them in Operations first.",
    });
  }

  // ---- disk headroom: a migration needs room for the journal and a backup ----
  try {
    const fs = statfsSync(config.dataDir);
    const freeBytes = Number(fs.bavail) * Number(fs.bsize);
    const freeMb = Math.round(freeBytes / 1_048_576);
    checks.push({
      id: "disk",
      level: freeMb < 256 ? "BLOCKED" : freeMb < 1024 ? "WARNING" : "READY",
      title: freeMb < 1024 ? "Low free space on the data volume" : "Data volume has headroom",
      detail: `${freeMb} MB free on ${config.dataDir}`,
      ...(freeMb < 1024
        ? { remedy: "Free space before updating: a migration writes a journal and a backup writes a copy of the database." }
        : {}),
    });
  } catch {
    // statfs is unavailable on some platforms/filesystems; silence is better than a fake verdict.
  }

  const level: ReadinessLevel = checks.some((c) => c.level === "BLOCKED")
    ? "BLOCKED"
    : checks.some((c) => c.level === "WARNING")
      ? "WARNING"
      : "READY";
  return { level, checks };
}

export async function buildUpdateStatus(
  db: Db,
  config: Pick<AppConfig, "dataDir">,
  http: SafeHttpClient,
  options: { check?: boolean } = {}
): Promise<UpdateStatus> {
  const channel = await getChannel(db);
  const sourceUrl = await setting(db, SETTING_SOURCE);

  let release: ReleaseInfo | null = null;
  let error: string | null = null;
  if (options.check) {
    const result = await fetchAvailableRelease(db, http);
    release = result.release;
    error = result.error;
  } else {
    const cached = await setting(db, SETTING_CACHED);
    release = cached ? (JSON.parse(cached) as ReleaseInfo) : null;
    error = await setting(db, SETTING_LAST_ERROR);
    // A cached release from a previous version of this instance is no longer an update.
    if (release && compareVersions(release.version, MEDIARR_VERSION) <= 0) release = null;
  }

  const applied = Object.keys(migrations).sort();
  return {
    current: {
      version: MEDIARR_VERSION,
      schemaVersion: applied.at(-1) ?? "none",
      channel,
      appliedMigrations: applied.length,
    },
    available: release,
    updateSourceConfigured: sourceUrl !== null,
    autoCheck: await readAutoCheck(db),
    rollback:
      rollbackFromHistory(await readRevisionHistory(db), listBackups(config)) ??
      rollbackFrom(listBackups(config), MEDIARR_VERSION),
    lastCheckedAt: await setting(db, SETTING_LAST_CHECK),
    lastCheckError: error,
    readiness: await evaluateReadiness(db, config, release),
    applyGuidance: {
      selfUpdateSupported: false,
      reason:
        "Mediarr has no access to the container runtime and cannot replace its own image. An application that can do that can be made to install something else.",
      steps: [
        "Take a backup from System → Backup / Restore (required when the release changes the schema).",
        "Pull the new image tag with your usual deployment tooling.",
        "Recreate the container with the same /config volume and environment.",
        "Mediarr applies pending migrations on start; watch the log for `schema upgraded`.",
        "Confirm the version here and check Operations for new attention items.",
      ],
    },
  };
}
