import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresDb, migrateToLatest, sql, type DbHandle } from "@mediarr/database";
import { Secret, type AppConfig } from "@mediarr/config";
import { MovieRepository } from "@mediarr/domain";
import { createBackup, listBackups, restoreDrill, verifyBackup } from "./services/backup.js";

/**
 * R19 — PostgreSQL DR through the PRODUCTION backup service (not just the DR primitives): a logical
 * archive is written, verified by checksum, and restore-drilled in a disposable database created and
 * dropped on the same server. Skipped unless TEST_POSTGRES_URL is configured.
 */
const baseUrl = process.env["TEST_POSTGRES_URL"];
const maybe = baseUrl ? describe : describe.skip;

maybe("PostgreSQL backup service", () => {
  const liveDbName = `mediarr_bktest_${Date.now()}`;
  let liveUrl: string;
  let handle: DbHandle;
  let config: Pick<AppConfig, "dataDir" | "database">;
  let tmp: string;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-bkpg-"));
    const admin = createPostgresDb(baseUrl!, { max: 1 });
    await sql.raw(`create database "${liveDbName}"`).execute(admin.db);
    await admin.destroy();
    const u = new URL(baseUrl!);
    u.pathname = `/${liveDbName}`;
    liveUrl = u.toString();
    handle = createPostgresDb(liveUrl, { max: 3 });
    await migrateToLatest(handle.db);
    await new MovieRepository(handle.db).create({ title: "Dune Part Two", year: 2024 });
    config = { dataDir: tmp, database: { driver: "postgres", url: new Secret(liveUrl) } };
  });

  afterAll(async () => {
    await handle.destroy();
    const admin = createPostgresDb(baseUrl!, { max: 1 });
    await sql.raw(`drop database if exists "${liveDbName}" with (force)`).execute(admin.db).catch(() => undefined);
    await admin.destroy();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("creates a logical archive, verifies it, and restore-drills it in a disposable database", async () => {
    const backup = await createBackup(handle.db, config);
    expect(backup.dialect).toBe("postgres");
    expect(backup.dbFile.endsWith(".dr.json")).toBe(true);
    expect(existsSync(path.join(tmp, "backups", backup.dbFile))).toBe(true);
    expect(listBackups(config).some((b) => b.name === backup.name)).toBe(true);

    const verify = await verifyBackup(config, backup.name);
    expect(verify.ok).toBe(true);
    expect(verify.checks.find((c) => c.name === "checksum")?.ok).toBe(true);

    const drill = await restoreDrill(config, backup.name);
    expect(drill.ok).toBe(true);
    expect(drill.counts.movies).toBeGreaterThanOrEqual(1);
  });

  it("detects a corrupted archive (checksum) and refuses to drill it", async () => {
    const backup = await createBackup(handle.db, config);
    const archivePath = path.join(tmp, "backups", backup.dbFile);
    const archive = JSON.parse(readFileSync(archivePath, "utf8")) as { tables: Record<string, unknown[]> };
    archive.tables["movies"] = [...(archive.tables["movies"] ?? []), { tampered: true }];
    rmSync(archivePath, { force: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(archivePath, JSON.stringify(archive));

    const verify = await verifyBackup(config, backup.name);
    expect(verify.ok).toBe(false);
    const drill = await restoreDrill(config, backup.name);
    expect(drill.ok).toBe(false);
    expect(drill.detail).toContain("verification failed");
  });
});
