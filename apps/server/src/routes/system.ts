import type { AppConfig } from "@mediarr/config";
import {
  healthResponseSchema,
  versionResponseSchema,
  type HealthResponse,
  type VersionResponse,
} from "@mediarr/contracts";
import { migrations, sql, type Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { resolveBuildInfo, type BuildInfo } from "../services/build-info.js";
import { backupFreshness, listBackups, readRestorability } from "../services/backup.js";
import type { Runtime } from "../services/runtime.js";

// Unpromoted builds never claim a manifest release number (see scripts/release-version.mjs).
export const MEDIARR_VERSION = resolveBuildInfo().version ?? "0.0.0-dev";
export const MEDIARR_LICENSE = "AGPL-3.0-only";
export const MEDIARR_SOURCE = "https://github.com/Jens-ITWorx/Mediarr";

export interface SystemRouteOptions {
  /** absolute path of the served web bundle, when the SPA is served by this process */
  webDistDir?: string;
  /** test seam — production resolves from env / build-info.json / git */
  buildInfo?: BuildInfo;
  /** test seam — process start instant */
  startedAt?: Date;
}

/**
 * Deployment health (P0A) is more than "HTTP 200". A container that answers requests but runs an
 * older schema than its code, whose job engine stopped ticking, or whose web bundle is missing is
 * not a healthy deployment — it is a deployment that will fail the first real user. Each check names
 * the subsystem and its status only; this endpoint is unauthenticated for container healthchecks and
 * must not disclose configuration or version detail (that lives behind auth in `/system/version`).
 */
export function registerSystemRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  runtime?: Runtime,
  options: SystemRouteOptions = {}
): void {
  const buildInfo = options.buildInfo ?? resolveBuildInfo();
  const startedAt = options.startedAt ?? new Date();
  const shippedMigrations = Object.keys(migrations).sort();

  async function appliedMigrationNames(): Promise<string[]> {
    // Kysely's Migrator ledger table; the same one `migrateToLatest` writes.
    const { rows } = await sql<{ name: string }>`select name from kysely_migration`.execute(db);
    return rows.map((r) => r.name).sort();
  }

  app.get(
    "/system/health",
    { schema: { response: { 200: healthResponseSchema }, tags: ["system"] } },
    async (req): Promise<HealthResponse> => {
      const checks: HealthResponse["checks"] = [];

      let start = performance.now();
      let dbOk = false;
      try {
        await sql`select 1`.execute(db);
        dbOk = true;
        checks.push({ name: "database", status: "healthy", durationMs: ms(start) });
      } catch (err) {
        req.log.error({ err, check: "database" }, "system health database check failed");
        checks.push({
          name: "database",
          status: "unhealthy",
          message: "database unavailable",
          durationMs: ms(start),
        });
      }

      start = performance.now();
      try {
        accessSync(config.dataDir, constants.W_OK);
        checks.push({ name: "data-dir", status: "healthy", durationMs: ms(start) });
      } catch {
        checks.push({
          name: "data-dir",
          status: "unhealthy",
          message: "data directory not writable",
          durationMs: ms(start),
        });
      }

      // H-secret: a key mismatch is a HARD unhealthy signal — the runtime cannot decrypt its stored
      // credentials (SECRETS_LOCKED). Never report healthy in this state.
      const keyStatus = runtime?.secretsKeyStatus();
      if (keyStatus && keyStatus.state === "key_mismatch") {
        checks.push({
          name: "secrets-key",
          status: "unhealthy",
          message: `SECRETS_LOCKED: ${keyStatus.reason}`,
          durationMs: 0,
        });
      } else if (keyStatus) {
        checks.push({ name: "secrets-key", status: "healthy", durationMs: 0 });
      }

      // Schema: the code's migration set must be fully applied. A pending migration means the
      // process started without upgrading (or against a foreign database) — requests would hit
      // missing columns. An applied migration this build does not know means a NEWER build wrote
      // the schema and this one was rolled back past a schema change: degraded, not fatal.
      if (dbOk) {
        start = performance.now();
        try {
          const applied = new Set(await appliedMigrationNames());
          const pending = shippedMigrations.filter((m) => !applied.has(m));
          const unknown = [...applied].filter((m) => !(m in migrations));
          if (pending.length > 0) {
            checks.push({
              name: "migrations",
              status: "unhealthy",
              message: `${pending.length} migration(s) not applied`,
              durationMs: ms(start),
            });
          } else if (unknown.length > 0) {
            checks.push({
              name: "migrations",
              status: "degraded",
              message: `${unknown.length} migration(s) from a newer build`,
              durationMs: ms(start),
            });
          } else {
            checks.push({ name: "migrations", status: "healthy", durationMs: ms(start) });
          }
        } catch (err) {
          req.log.error({ err, check: "migrations" }, "system health migration check failed");
          checks.push({
            name: "migrations",
            status: "unhealthy",
            message: "migration ledger unreadable",
            durationMs: ms(start),
          });
        }
      }

      // Jobs: the durable job engine is the automation heartbeat. "Started but no tick within a
      // generous multiple of its poll interval" is a wedged scheduler, not a busy one.
      if (runtime) {
        const engine = runtime.engine;
        if (!engine.isRunning) {
          checks.push({
            name: "jobs",
            status: "degraded",
            message: "job engine not started",
            durationMs: 0,
          });
        } else {
          const last = engine.lastTickAt;
          const staleAfterMs = Math.max(30_000, engine.pollMs * 20);
          if (!last) {
            // freshly started — the first tick has not completed yet; only stale if it never does
            const sinceStart = Date.now() - startedAt.getTime();
            checks.push(
              sinceStart > staleAfterMs
                ? {
                    name: "jobs",
                    status: "unhealthy",
                    message: "job engine never ticked",
                    durationMs: 0,
                  }
                : { name: "jobs", status: "healthy", durationMs: 0 }
            );
          } else if (Date.now() - last.getTime() > staleAfterMs) {
            checks.push({
              name: "jobs",
              status: "unhealthy",
              message: "job engine stalled",
              durationMs: 0,
            });
          } else {
            checks.push({ name: "jobs", status: "healthy", durationMs: 0 });
          }
        }
      }

      // Web assets: only meaningful when this process serves the SPA. A missing index.html means
      // the API is up but every browser gets a blank page.
      if (options.webDistDir) {
        const ok = existsSync(path.join(options.webDistDir, "index.html"));
        checks.push(
          ok
            ? { name: "web-assets", status: "healthy", durationMs: 0 }
            : {
                name: "web-assets",
                status: "unhealthy",
                message: "web bundle missing",
                durationMs: 0,
              }
        );
      }

      const worst = checks.some((c) => c.status === "unhealthy")
        ? "unhealthy"
        : checks.some((c) => c.status === "degraded")
          ? "degraded"
          : "healthy";
      return { status: worst, checks };
    }
  );

  app.get(
    "/system/version",
    { schema: { response: { 200: versionResponseSchema }, tags: ["system"] } },
    async (): Promise<VersionResponse> => {
      let schemaCurrent = false;
      let schemaVersion = "unknown";
      try {
        const applied = await appliedMigrationNames();
        schemaVersion = applied.at(-1) ?? "none";
        schemaCurrent = shippedMigrations.every((m) => applied.includes(m));
      } catch {
        schemaVersion = "unknown";
      }
      return {
        version: buildInfo.version ?? MEDIARR_VERSION,
        apiVersion: "v1" as const,
        license: MEDIARR_LICENSE,
        source: MEDIARR_SOURCE,
        revision: buildInfo.revision,
        revisionSource: buildInfo.source,
        buildTime: buildInfo.buildTime,
        startedAt: startedAt.toISOString(),
        uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAt.getTime()) / 1000)),
        runtime: {
          node: process.version,
          dbDriver: config.database.driver,
          schemaVersion,
          schemaCurrent,
        },
        // ST105: the shell's health chip warns when backups went quiet or the last drill failed.
        ...(() => {
          try {
            const newest = listBackups(config)[0];
            return { backup: backupFreshness(newest?.createdAt ?? null, readRestorability(config).lastAttempt) };
          } catch {
            return {};
          }
        })(),
      };
    }
  );
}

function ms(start: number): number {
  return Math.round((performance.now() - start) * 100) / 100;
}
