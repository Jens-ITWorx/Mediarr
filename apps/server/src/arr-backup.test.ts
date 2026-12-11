import AdmZip from "adm-zip";
import SqliteDatabase from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { readArrBackup } from "./services/arrBackup.js";

function archive(app: "sonarr" | "radarr", tag = "Offline", unknownQuality = false) {
  const sqlite = new SqliteDatabase(":memory:");
  try {
    sqlite.exec(`CREATE TABLE QualityProfiles(Id INTEGER,Name TEXT,Items TEXT,Cutoff INTEGER,UpgradeAllowed INTEGER,MinFormatScore INTEGER,CutoffFormatScore INTEGER,FormatItems TEXT);
      CREATE TABLE QualityDefinitions(Id INTEGER,Quality INTEGER,MinSize REAL,MaxSize REAL,PreferredSize REAL);
      CREATE TABLE Tags(Id INTEGER,Label TEXT);
      CREATE TABLE Indexers(Id INTEGER,Name TEXT,Implementation TEXT,Settings TEXT,EnableRss INTEGER,EnableAutomaticSearch INTEGER);`);
    const ids = app === "radarr" ? [25,26,1,2,4,14,5,6,9,15,3,7,30,16,17,18,19,31] : [3];
    sqlite.prepare("INSERT INTO QualityProfiles VALUES(1,'Offline HD',?,3,1,0,0,'[]')")
      .run(JSON.stringify(ids.map((id) => ({ quality: unknownQuality ? 999 : id, allowed: id === 3 }))));
    sqlite.prepare("INSERT INTO QualityDefinitions VALUES(1,3,1,100,50)").run();
    sqlite.prepare("INSERT INTO Tags VALUES(1,?)").run(tag);
    sqlite.prepare("INSERT INTO Indexers VALUES(1,'Offline indexer','Newznab',?,1,1)")
      .run(JSON.stringify({ baseUrl: "https://offline.example", apiPath: "/api", apiKey: "private-backup-key", categories: [2000] }));
    const zip = new AdmZip();
    zip.addFile(`${app}.db`, sqlite.serialize()); zip.addFile("INFO", Buffer.from("v4.0.1\n2026-11-16"));
    zip.addFile("config.xml", Buffer.from("<Config><ApiKey>excluded-secret</ApiKey></Config>"));
    return zip.toBuffer();
  } finally { sqlite.close(); }
}

describe("offline Arr configuration backups", () => {
  it.each(["sonarr", "radarr"] as const)("reads %s configuration without config.xml, library state or fabricated quality names", async (app) => {
    const input = archive(app);
    const snapshot = await readArrBackup(input, app);
    expect(snapshot.qualityProfiles[0]?.items).toContainEqual({ quality: { id: 3, name: "WEBDL-1080p" }, allowed: true });
    expect(snapshot.tags).toEqual([{ id: 1, label: "Offline" }]);
    expect(snapshot.indexers[0]?.fields).toContainEqual({ name: "apiKey", value: "private-backup-key" });
    expect(snapshot.source.location).toMatch(/^backup-sha256:[a-f0-9]{64}$/);
    expect(snapshot.movies).toEqual([]); expect(snapshot.series).toEqual([]);
    expect(snapshot.downloadClients).toEqual([]); expect(JSON.stringify(snapshot)).not.toContain("excluded-secret");
    await expect(readArrBackup(input, app === "sonarr" ? "radarr" : "sonarr")).rejects.toThrow();
    await expect(readArrBackup(archive(app, "Offline", true), app)).rejects.toThrow("Unknown backup quality");
  });

  it("refuses ambiguous members and oversized decompressed backup members before SQLite admission", async () => {
    const zip = new AdmZip(archive("sonarr"));
    zip.addFile("radarr.db", Buffer.from("SQLite format 3\0"));
    await expect(readArrBackup(zip.toBuffer(), "sonarr")).rejects.toThrow("exactly one");
    const huge = new AdmZip(); huge.addFile("sonarr.db", Buffer.alloc(129 * 1024 ** 2));
    await expect(readArrBackup(huge.toBuffer(), "sonarr")).rejects.toThrow("oversized");
  });

  it.each(["sonarr", "radarr"] as const)("previews %s under Observe, binds the exact archive and applies only reviewed configuration after a recovery snapshot", async (sourceApp) => {
    const context = await createSqliteTestDb();
    const directory = mkdtempSync(path.join(tmpdir(), "mediarr-arr-backup-"));
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(context.handle.db, { dataDir: directory, masterKey: "ab".repeat(32) });
    const app = await buildApp({ config, dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-web") });
    try {
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
      const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
      // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
      await runtime.mode.setObserve(true);
      const payload = { app: sourceApp, zipBase64: archive(sourceApp).toString("base64"), arrSizePolicy: "native-reviewed" };
      const preview = await app.inject({ method: "POST", url: "/api/v1/migration/arr/backup/preview", headers: { cookie }, payload });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.body).not.toContain("private-backup-key"); expect(preview.body).not.toContain("excluded-secret");
      expect(preview.json().plan.items.some((item: { kind: string }) => item.kind === "quality-profile"), preview.body).toBe(true);
      expect(await context.handle.db.selectFrom("compat_tags").selectAll().execute()).toEqual([]);
      const apply = (input = payload) => app.inject({ method: "POST", url: "/api/v1/migration/arr/backup/apply", headers: { cookie }, payload: { ...input, reportId: preview.json().reportId } });
      expect((await apply()).statusCode).toBe(503);
      await context.handle.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
        .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "0" })).execute();
      expect((await apply({ ...payload, zipBase64: archive(sourceApp, "Changed").toString("base64") })).statusCode).toBe(409);
      const result = await apply();
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().result.failed).toEqual([]);
      expect(result.json().backupPath).toContain("backups");
      expect(await context.handle.db.selectFrom("compat_tags").select("label").execute()).toEqual([{ label: "Offline" }]);
      const indexer = await context.handle.db.selectFrom("indexers").select("api_key").executeTakeFirstOrThrow();
      expect(indexer.api_key).not.toBe("private-backup-key");
      expect(runtime.secretBox!.decrypt(indexer.api_key!)).toBe("private-backup-key");
      expect(await context.handle.db.selectFrom("jobs").select("id").execute()).toEqual([]);
      expect(await context.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
    } finally {
      await runtime.stop(); await app.close(); await context.handle.destroy();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
