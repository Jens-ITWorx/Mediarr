import os from "node:os";
import type { AppConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { migrations } from "@mediarr/database";
import { redactDeep } from "@mediarr/migration";
import { scanForSecrets } from "./secretScan.js";
import { MEDIARR_VERSION } from "../routes/system.js";
import { listBackups } from "./backup.js";
import {
  hideAdultFile,
  hideAdultRef,
  hidePrivateCorrelation,
  hidePrivateIncident,
  isAdultJobType,
} from "./adultScope.js";

/**
 * Redacted Support Bundle (OPERATIONS_RESILIENCE §6, §20): one JSON document a user can attach to a
 * bug report.
 *
 * Three layers, because any single one fails eventually:
 *  1. queries never SELECT a credential column — the secret is not in the document to begin with;
 *  2. `redactDeep` blanks anything whose KEY names a secret;
 *  3. an automated VALUE scan runs last and redacts anything that still looks like a credential, so
 *     a field added later cannot quietly start leaking. What it caught is reported in the bundle,
 *     because a silent catch would hide a real bug from the people reading it.
 *
 * The bundle answers "what is this deployment and what has it been doing", so it carries the state
 * of every subsystem an operator would be asked about — including the ones added most recently,
 * which are exactly the ones a bug report is most likely to be about.
 *
 * The optional adult domain is ALWAYS excluded (ADULT_DOMAIN_PLAN), whoever builds the bundle:
 * adult-ref and private-correlation events/jobs/grabs, `adult.*` jobs, privacy-scoped incidents,
 * adult-bound files and the adult tables never reach a document meant to leave the deployment.
 */
export async function buildSupportBundle(
  db: Db,
  config: AppConfig
): Promise<Record<string, unknown>> {
  const [
    integrations,
    targets,
    indexers,
    clients,
    recentEvents,
    jobs,
    reports,
    counts,
    notifications,
    security,
    operations,
  ] = await Promise.all([
      db
        .selectFrom("integrations")
        .select(["kind", "name", "enabled", "last_health", "last_health_at"])
        .execute(),
      db.selectFrom("notification_targets").select(["kind", "name", "events", "enabled"]).execute(),
      db.selectFrom("indexers").select(["name", "protocol", "enabled", "priority"]).execute(),
      db.selectFrom("download_clients").select(["name", "kind", "enabled", "priority"]).execute(),
      db
        .selectFrom("events")
        .select(["type", "occurred_at", "resource_ref"])
        .where(hideAdultRef("events.resource_ref"))
        .where(hidePrivateCorrelation("events.correlation_id"))
        .orderBy("occurred_at", "desc")
        .limit(100)
        .execute(),
      db
        .selectFrom("jobs")
        .select(["type", "status"])
        .where("type", "not like", "adult.%")
        .where(hideAdultRef("jobs.resource_ref"))
        .where(hidePrivateCorrelation("jobs.correlation_id"))
        .orderBy("queued_at", "desc")
        .limit(500)
        .execute(),
      db
        .selectFrom("migration_reports")
        .select(["source_app", "source_version", "mode", "created_at"])
        .orderBy("created_at", "desc")
        .limit(5)
        .execute(),
      (async () => {
        const out: Record<string, number> = {};
        for (const table of ["movies", "series", "episodes"] as const) {
          const row = await db
            .selectFrom(table)
            .select((eb) => eb.fn.countAll<number>().as("n"))
            .executeTakeFirstOrThrow();
          out[table] = Number(row.n);
        }
        const count = (row: { n: number | string | bigint }) => Number(row.n);
        out.file_assets = count(
          await db
            .selectFrom("file_assets")
            .select((eb) => eb.fn.countAll<number>().as("n"))
            .where(hideAdultFile("file_assets.id"))
            .executeTakeFirstOrThrow()
        );
        out.grabs = count(
          await db
            .selectFrom("grabs")
            .select((eb) => eb.fn.countAll<number>().as("n"))
            .where(hideAdultRef("grabs.resource_ref"))
            .where(hidePrivateCorrelation("grabs.correlation_id"))
            .executeTakeFirstOrThrow()
        );
        out.events = count(
          await db
            .selectFrom("events")
            .select((eb) => eb.fn.countAll<number>().as("n"))
            .where(hideAdultRef("events.resource_ref"))
            .where(hidePrivateCorrelation("events.correlation_id"))
            .executeTakeFirstOrThrow()
        );
        return out;
      })(),
      /** Notification routing: is anything configured, and is it actually delivering? */
      (async () => {
        const rules = await db
          .selectFrom("notification_rules")
          .select(["enabled", "min_severity", "quiet_hours", "group_window_seconds", "digest"])
          .execute();
        const incidents = await db
          .selectFrom("notification_incidents")
          .select(["event_class", "severity", "occurrences", "delivered_at", "digest_pending"])
          .where(hidePrivateIncident("notification_incidents.privacy_scope"))
          .where(hideAdultRef("notification_incidents.resource_ref"))
          .where(hidePrivateCorrelation("notification_incidents.correlation_id"))
          .orderBy("last_seen_at", "desc")
          .limit(50)
          .execute();
        return {
          ruleCount: rules.length,
          enabledRules: rules.filter((r) => Number(r.enabled) === 1).length,
          rulesWithQuietHours: rules.filter((r) => r.quiet_hours !== null).length,
          digestRules: rules.filter((r) => Number(r.digest) === 1).length,
          recentIncidents: incidents.map((i) => ({
            eventClass: i.event_class,
            severity: i.severity,
            occurrences: Number(i.occurrences),
            delivered: i.delivered_at !== null,
            digestPending: Number(i.digest_pending) === 1,
          })),
        };
      })(),
      /**
       * Security posture as COUNTS only. "How many accounts have no second factor" is exactly what a
       * support conversation needs; who they are is not.
       */
      (async () => {
        const users = await db.selectFrom("users").select(["id", "role", "disabled_at"]).execute();
        const mfa = await db.selectFrom("user_mfa").select(["user_id", "confirmed_at"]).execute();
        const confirmed = new Set(
          mfa.filter((m) => m.confirmed_at !== null).map((m) => m.user_id)
        );
        const sessions = await db
          .selectFrom("sessions")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .executeTakeFirstOrThrow();
        return {
          users: users.length,
          admins: users.filter((u) => u.role === "admin").length,
          disabled: users.filter((u) => u.disabled_at !== null).length,
          withConfirmedMfa: users.filter((u) => confirmed.has(u.id)).length,
          activeSessions: Number(sessions.n),
        };
      })(),
      /** Runtime mode and what is currently demanding attention — the first question in any triage. */
      (async () => {
        const attention = await db
          .selectFrom("attention_incidents")
          .select(["kind", "severity", "state", "occurrences"])
          .where("state", "=", "open")
          .where(hidePrivateIncident("attention_incidents.privacy_scope"))
          .execute();
        const settings = await db
          .selectFrom("app_settings")
          .select(["key", "value"])
          .where("key", "in", ["runtime.mode", "runtime.observe"])
          .execute();
        return {
          openAttention: attention.map((a) => ({
            kind: a.kind,
            severity: a.severity,
            occurrences: Number(a.occurrences),
          })),
          // The runtime mode explains behaviour that otherwise reads as a bug ("nothing downloads"),
          // so it is the first thing a bundle should say.
          runtime: Object.fromEntries(settings.map((r) => [r.key, r.value])),
        };
      })(),
    ]);

  const jobCounts: Record<string, Record<string, number>> = {};
  for (const job of jobs) {
    if (isAdultJobType(job.type)) continue;
    const byStatus = (jobCounts[job.type] ??= {});
    byStatus[job.status] = (byStatus[job.status] ?? 0) + 1;
  }

  const bundle = {
    generatedAt: new Date().toISOString(),
    app: {
      version: MEDIARR_VERSION,
      schemaVersion: Object.keys(migrations).sort().at(-1),
      node: process.version,
      platform: `${os.platform()} ${os.release()} (${os.arch()})`,
      uptimeSeconds: Math.round(process.uptime()),
    },
    config: {
      env: config.env,
      databaseDriver: config.database.driver,
      logLevel: config.logLevel,
      allowPrivateHostsCount: config.allowPrivateHosts.length, // hosts themselves may be sensitive
      webDistConfigured: Boolean(config.webDistDir),
      keyRotationActive: Boolean(config.secretKeyPrevious),
      offsiteBackupConfigured: Boolean(config.offsiteBackup),
    },
    library: counts,
    integrations: integrations.map((i) => ({
      kind: i.kind,
      name: i.name,
      enabled: i.enabled === 1,
      lastHealth: i.last_health ? (JSON.parse(i.last_health) as unknown) : null,
      lastHealthAt: i.last_health_at,
    })),
    notificationTargets: targets.map((t) => ({
      kind: t.kind,
      name: t.name,
      events: JSON.parse(t.events) as unknown,
      enabled: t.enabled === 1,
    })),
    indexers,
    downloadClients: clients,
    jobs: jobCounts,
    notifications,
    security,
    operations,
    recentEvents,
    migrationReports: reports,
    backups: listBackups(config).map((b) => ({
      name: b.name,
      createdAt: b.createdAt,
      schemaVersion: b.schemaVersion,
      sizeBytes: b.sizeBytes,
    })),
  };

  // Belt and braces: redact by key name, then scan the VALUES for anything credential-shaped that
  // no key name would have caught. The scan runs LAST so it also covers whatever redactDeep left.
  const scanned = scanForSecrets(redactDeep(bundle), { redact: true });
  return {
    ...(scanned.value as Record<string, unknown>),
    /**
     * What the value scan removed. Empty is the expected result — a non-empty list means a field is
     * carrying something it should not, and the bundle says so rather than hiding a real bug behind
     * a successful redaction.
     */
    redactionReport: {
      scannedValues: true,
      findings: scanned.findings,
    },
  };
}
