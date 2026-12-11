import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  compareVersions,
  evaluateReadiness,
  putSetting,
  rollbackFrom,
  safeImageReference,
  type ReleaseInfo,
} from "./services/updates.js";

/**
 * Update / Release Center (§21–§25).
 *
 * Two properties decide whether this feature helps or hurts:
 *
 *  1. **Mediarr never updates itself.** There is no apply endpoint and no path to the container
 *     runtime. A route inventory assertion keeps it that way, because "we should add an update
 *     button" is exactly the kind of convenience that gets added later without the security
 *     argument being revisited.
 *  2. **BLOCKED means something would actually break.** A readiness verdict nobody believes is worse
 *     than none: it trains an operator to click past the one warning that mattered. So each level is
 *     tested against the real state that must produce it.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const routes: { method: string; url: string }[] = [];

const RELEASE: ReleaseInfo = {
  version: "9.9.9",
  channel: "stable",
  publishedAt: "2026-08-01T00:00:00.000Z",
  notes: "Test release",
  newMigrations: 1,
  minimumVersion: null,
  breaking: false,
  digest: null,
};

function config() {
  return loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
}

/** Write a backup manifest the readiness check will find, as `listBackups` reads them. */
function seedBackup(ageHours: number): void {
  const dir = path.join(tmp, "backups");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "backup-test.manifest.json"),
    JSON.stringify({
      createdAt: new Date(Date.now() - ageHours * 3_600_000).toISOString(),
      schemaVersion: "0051_notification_intelligence",
      sizeBytes: 1024,
    })
  );
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-updates-"));
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config: config(),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
    onRoute: (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const m of methods) routes.push({ method: m.toUpperCase(), url: r.url });
    },
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  rmSync(path.join(tmp, "backups"), { recursive: true, force: true });
  await dbCtx.handle.db.deleteFrom("file_operations").execute();
  await dbCtx.handle.db.deleteFrom("import_plans").execute();
  await dbCtx.handle.db.deleteFrom("attention_incidents").execute();
});

describe("update readiness", () => {
  it("BLOCKS a schema-changing release when no backup exists", async () => {
    const result = await evaluateReadiness(dbCtx.handle.db, config(), RELEASE);
    expect(result.level).toBe("BLOCKED");
    const backup = result.checks.find((c) => c.id === "backup")!;
    expect(backup.level).toBe("BLOCKED");
    // the verdict must name the consequence, not just say "no"
    expect(backup.detail).toMatch(/schema/i);
    expect(backup.remedy).toBeTruthy();
  });

  it("does not block on a missing backup when the release changes no schema", async () => {
    const result = await evaluateReadiness(dbCtx.handle.db, config(), {
      ...RELEASE,
      newMigrations: 0,
    });
    expect(result.checks.find((c) => c.id === "backup")!.level).toBe("WARNING");
    expect(result.level).not.toBe("BLOCKED");
  });

  it("BLOCKS while file operations are in flight", async () => {
    seedBackup(1);
    await dbCtx.handle.db
      .insertInto("import_plans")
      .values({
        id: "plan-1",
        status: "executing",
        plan: "{}",
        correlation_id: "corr-1",
        created_at: nowIso(),
        updated_at: nowIso(),
        completed_at: null,
        error: null,
      } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("file_operations")
      .values({
        id: "op-1",
        plan_id: "plan-1",
        step_index: 0,
        kind: "move",
        source_path: "/a",
        target_path: "/b",
        expected: "{}",
        state: "in_progress",
        attempt: 1,
        started_at: nowIso(),
        finished_at: null,
        error: null,
      } as never)
      .execute();

    const result = await evaluateReadiness(dbCtx.handle.db, config(), RELEASE);
    expect(result.level).toBe("BLOCKED");
    const check = result.checks.find((c) => c.id === "file-operations")!;
    expect(check.level).toBe("BLOCKED");
    // restarting mid-move is the specific danger, and the check says so
    expect(check.detail).toMatch(/interrupt/i);
  });

  it("BLOCKS an upgrade the release itself refuses", async () => {
    seedBackup(1);
    const result = await evaluateReadiness(dbCtx.handle.db, config(), {
      ...RELEASE,
      minimumVersion: "99.0.0",
    });
    expect(result.checks.find((c) => c.id === "minimum-version")?.level).toBe("BLOCKED");
    expect(result.level).toBe("BLOCKED");
  });

  it("WARNS rather than blocks on unresolved critical incidents", async () => {
    seedBackup(1);
    await dbCtx.handle.db
      .insertInto("attention_incidents")
      .values({
        id: "att-1",
        fingerprint: "f1",
        kind: "provider",
        severity: "critical",
        title: "Provider down",
        detail: null,
        source: "test",
        affected: null,
        actions: "[]",
        occurrences: 1,
        first_seen_at: nowIso(),
        last_seen_at: nowIso(),
        state: "open",
        snoozed_until: null,
        resolved_at: null,
        updated_at: nowIso(),
      } as never)
      .execute();

    const result = await evaluateReadiness(dbCtx.handle.db, config(), RELEASE);
    // a known fault makes an update harder to diagnose, but it does not endanger data
    expect(result.checks.find((c) => c.id === "attention")?.level).toBe("WARNING");
    expect(result.level).toBe("WARNING");
  });

  it("reports READY when a fresh backup exists and nothing is in flight", async () => {
    seedBackup(1);
    const result = await evaluateReadiness(dbCtx.handle.db, config(), RELEASE);
    expect(result.level).toBe("READY");
    expect(result.checks.every((c) => c.level === "READY")).toBe(true);
  });

  it("every check carries evidence, not just a verdict", async () => {
    seedBackup(1);
    const result = await evaluateReadiness(dbCtx.handle.db, config(), RELEASE);
    for (const check of result.checks) {
      expect(check.detail.length, check.id).toBeGreaterThan(10);
      expect(check.title.length, check.id).toBeGreaterThan(3);
    }
  });
});

describe("update status API", () => {
  it("reports the running version and says no source is configured", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/system/updates",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      current: { version: string; schemaVersion: string; channel: string };
      available: unknown;
      updateSourceConfigured: boolean;
      applyGuidance: { selfUpdateSupported: boolean; steps: string[] };
    }>();
    expect(body.current.version).toBeTruthy();
    expect(body.current.schemaVersion).toMatch(/^\d{4}_/);
    expect(body.current.channel).toBe("stable");
    // No source is the DEFAULT, and it is not an error: a self-hosted product must not phone home to
    // an endpoint nobody configured.
    expect(body.updateSourceConfigured).toBe(false);
    expect(body.available).toBeNull();
    expect(body.applyGuidance.selfUpdateSupported).toBe(false);
    expect(body.applyGuidance.steps.length).toBeGreaterThan(2);
  });

  it("persists the channel and the source", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/system/updates/settings",
      headers: { cookie },
      payload: { channel: "beta", manifestUrl: "https://releases.example.test/mediarr.json" },
    });
    expect(res.statusCode).toBe(200);
    const after = await app.inject({
      method: "GET",
      url: "/api/v1/system/updates",
      headers: { cookie },
    });
    const body = after.json<{ current: { channel: string }; updateSourceConfigured: boolean }>();
    expect(body.current.channel).toBe("beta");
    expect(body.updateSourceConfigured).toBe(true);
    await putSetting(dbCtx.handle.db, "release.manifestUrl", null);
    await putSetting(dbCtx.handle.db, "release.channel", "stable");
  });

  it("ST110: persists the opt-in daily check", async () => {
    const put = (autoCheck: boolean) =>
      app.inject({
        method: "PUT",
        url: "/api/v1/system/updates/settings",
        headers: { cookie },
        payload: { autoCheck },
      });
    expect((await put(true)).json<{ status: { autoCheck: boolean } }>().status.autoCheck).toBe(true);
    expect((await put(false)).json<{ status: { autoCheck: boolean } }>().status.autoCheck).toBe(false);
  });

  it("rejects a source that is not a URL", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/system/updates/settings",
      headers: { cookie },
      payload: { manifestUrl: "not a url" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("keeps update information admin-only", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/system/updates" });
    expect(res.statusCode).toBe(401);
  });

  it("exposes NO endpoint that applies an update", () => {
    // Mediarr must not be able to replace its own image: it has no path to the container runtime,
    // and an application that could would be a far more valuable target. If someone adds an apply
    // route later, this fails and the security argument gets made again rather than skipped.
    const applyish = routes.filter(
      (r) =>
        /\/updates?\//.test(r.url) &&
        /(apply|install|upgrade|restart|self)/i.test(r.url)
    );
    expect(applyish).toEqual([]);
  });
});

describe("ST111/ST112 update helpers", () => {
  it("accepts only plain image references for copyable commands", () => {
    expect(safeImageReference("ghcr.io/example/mediarr:1.4.0")).toBe("ghcr.io/example/mediarr:1.4.0");
    expect(safeImageReference("registry.local:5000/mediarr@sha256:" + "a".repeat(64))).not.toBeNull();
    expect(safeImageReference("mediarr:1.4.0; rm -rf /")).toBeNull();
    expect(safeImageReference("$(curl evil)")).toBeNull();
    expect(safeImageReference(42)).toBeNull();
  });

  it("finds the newest backup made by an earlier version", () => {
    const backups = [
      { name: "b3", appVersion: "1.4.0", createdAt: "2026-11-09T00:00:00Z", schemaVersion: "0210" },
      { name: "b2", appVersion: "1.3.2", createdAt: "2026-11-08T00:00:00Z", schemaVersion: "0190" },
      { name: "b1", appVersion: "1.3.1", createdAt: "2026-11-01T00:00:00Z", schemaVersion: "0185" },
    ];
    expect(rollbackFrom(backups, "1.4.0")).toEqual({
      previousVersion: "1.3.2",
      backupName: "b2",
      backupCreatedAt: "2026-11-08T00:00:00Z",
      backupSchemaVersion: "0190",
    });
    expect(rollbackFrom(backups.slice(0, 1), "1.4.0")).toBeNull();
  });
});

describe("version comparison", () => {
  it("orders releases the way an operator expects", () => {
    expect(compareVersions("1.2.3", "1.2.4")).toBe(-1);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    // a pre-release of the same number is not newer than the release itself
    expect(compareVersions("1.2.3-rc1", "1.2.3")).toBe(0);
  });
});
