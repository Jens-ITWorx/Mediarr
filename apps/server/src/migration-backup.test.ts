import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import SqliteDatabase from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, secret } from "@mediarr/config";
import { createSqliteDb, migrateToLatest, nowIso, sql } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { listBackups, verifyBackup } from "./services/backup.js";
import * as backupService from "./services/backup.js";

async function fixture(driver: "sqlite" | "postgres" = "sqlite") {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-migration-backup-"));
  const sqlitePath = path.join(dir, "live.db");
  const handle = createSqliteDb(sqlitePath);
  await migrateToLatest(handle.db);
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
  config.database = driver === "sqlite" ? { driver, sqlitePath } : { driver, url: secret("postgresql://unused") };
  const runtime = createRuntime(handle.db, { pollMs: 25, dataDir: dir });
  const app = await buildApp({ config, dbHandle: handle, runtime, webDistDir: path.join(dir, "no-web") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const apply = () => app.inject({ method: "POST", url: "/api/v1/config/import", headers: { cookie }, payload: { bundle: { version: 1, naming: { "naming.movieFile": "{MovieTitle} [{Year}]" } } } });
  return { dir, sqlitePath, config, db: handle.db, runtime, apply, cleanup: async () => { await runtime.stop(); await app.close(); await handle.destroy(); rmSync(dir, { recursive: true, force: true }); } };
}

describe("migration pre-apply recovery snapshot", () => {
  it.each(["before-backup", "after-backup"] as const)("rechecks Observe %s after the request was admitted", async (phase) => {
    const f = await fixture();
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const realAuthorize = f.runtime.effectBroker.authorize.bind(f.runtime.effectBroker);
    const realBackup = backupService.createBackup;
    const authorizer = vi.spyOn(f.runtime.effectBroker, "authorize").mockImplementation(async (effect, operation) => {
      if (phase === "before-backup" && operation === "migration.backup") {
        reached.resolve(); await resume.promise;
      }
      return realAuthorize(effect, operation);
    });
    const backup = vi.spyOn(backupService, "createBackup").mockImplementation(async (...args) => {
      const result = await realBackup(...args);
      if (phase === "after-backup") { reached.resolve(); await resume.promise; }
      return result;
    });
    const applying = f.apply().then((response) => response);
    try {
      expect(await Promise.race([reached.promise.then(() => true), applying.then(() => false)])).toBe(true);
      await f.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })).execute();
      resume.resolve();
      const response = await applying;
      expect(response.statusCode).toBe(503);
      expect(await f.db.selectFrom("app_settings").select("value").where("key", "=", "naming.movieFile").executeTakeFirst()).toBeUndefined();
      expect(await f.db.selectFrom("migration_reports").select("id").where("mode", "=", "apply").execute()).toEqual([]);
      expect(listBackups(f.config)).toHaveLength(phase === "before-backup" ? 0 : 1);
    } finally {
      resume.resolve(); await applying;
      authorizer.mockRestore(); backup.mockRestore(); await f.cleanup();
    }
  });
  it("includes committed WAL state and creates a verifiable snapshot before applying", async () => {
    const f = await fixture();
    try {
      await sql`PRAGMA wal_checkpoint(TRUNCATE)`.execute(f.db);
      await sql`PRAGMA wal_autocheckpoint=0`.execute(f.db);
      await f.db.insertInto("app_settings").values({ key: "migration.backup.wal-proof", value: "committed before import", updated_at: nowIso() }).execute();
      expect(statSync(`${f.sqlitePath}-wal`).size).toBeGreaterThan(0);
      const response = await f.apply();
      expect(response.statusCode).toBe(200);
      const snapshot = new SqliteDatabase(response.json().backupPath, { readonly: true });
      try {
        expect(snapshot.prepare("SELECT value FROM app_settings WHERE key = ?").get("migration.backup.wal-proof")).toEqual({ value: "committed before import" });
        expect(snapshot.prepare("SELECT value FROM app_settings WHERE key = ?").get("naming.movieFile")).toBeUndefined();
      } finally { snapshot.close(); }
      const backups = listBackups(f.config);
      expect(backups).toHaveLength(1);
      expect((await verifyBackup(f.config, backups[0]!.name)).ok).toBe(true);
    } finally { await f.cleanup(); }
  });

  it.each(["sqlite", "postgres"] as const)("refuses %s apply when the recovery snapshot cannot be written", async (driver) => {
    // The PostgreSQL branch fails at the real archive directory creation, before querying a
    // dialect-specific database. This checks failure propagation, not PostgreSQL restore parity.
    const f = await fixture(driver);
    try {
      writeFileSync(path.join(f.dir, "backups"), "blocks backup directory creation");
      const response = await f.apply();
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(await f.db.selectFrom("app_settings").select("value").where("key", "=", "naming.movieFile").executeTakeFirst()).toBeUndefined();
      expect(await f.db.selectFrom("migration_reports").select("id").where("mode", "=", "apply").execute()).toEqual([]);
    } finally { await f.cleanup(); }
  });
});
