import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import AdmZip from "adm-zip";
import { ComicRepository } from "@mediarr/comics";
import { inspectExistingComic, registerExistingComic } from "./services/existing-comics.js";
import { AcquisitionExclusionRepository, FileAssetRepository } from "@mediarr/domain";
import { collectHuntTargets } from "./services/huntDomainScanners.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { sourceReadiness } from "./services/migrationSourceReadiness.js";
import { syncComicSeriesMonitorSources } from "./services/comicAdoption.js";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** P1D — the Migration Center previews a Mylar3 instance through the same immutable-report flow. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let donor: Server;
let donorUrl: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-mylar-"));
  donor = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("content-type", "application/json");
    if (url.searchParams.get("apikey") !== "mylar-key")
      return res.end(JSON.stringify({ success: false, error: { message: "Incorrect API key" } }));
    switch (url.searchParams.get("cmd")) {
      case "getVersion":
        return res.end(JSON.stringify({ success: true, data: { version: "v0.8.2" } }));
      case "getIndex":
        return res.end(
          JSON.stringify({
            success: true,
            data: [
              {
                id: "6306",
                name: "100 Bullets",
                status: "Active",
                publisher: "DC Comics",
                year: "1999",
                totalIssues: 2,
              },
            ],
          })
        );
      case "getComic":
        return res.end(
          JSON.stringify({
            success: true,
            data: {
              comic: [],
              issues: [
                { id: "1", number: "1", status: "Downloaded" },
                { id: "2", number: "2", status: "Wanted" },
              ],
              annuals: [],
            },
          })
        );
      default:
        return res.end(JSON.stringify({ success: false, error: { message: "unknown" } }));
    }
  });
  await new Promise<void>((r) => donor.listen(0, "127.0.0.1", r));
  const addr = donor.address();
  donorUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: config });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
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
  vi.restoreAllMocks();
  await app.close();
  await runtime.stop();
  await dbCtx.cleanup();
  await new Promise<void>((r) => donor.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

describe("Mylar preview through the Migration Center", () => {
  it("stores an immutable, secret-free preview report for a Mylar source", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/migration/arr/preview",
      headers: { cookie },
      payload: { app: "mylar", url: donorUrl, apiKey: "mylar-key" },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      reportId: string;
      plan: {
        source: { app: string; version: string | null };
        items: { kind: string; name: string; action: string; detail?: string }[];
      };
    };
    expect(body.plan.source).toMatchObject({ app: "mylar", version: "v0.8.2" });
    expect(body.plan.items).toEqual([
      expect.objectContaining({ kind: "comic-series", name: "100 Bullets", action: "create" }),
    ]);
    expect(body.plan.items[0]!.detail).toContain("1 downloaded");
    expect(res.body).not.toContain("mylar-key");
    const stored = await dbCtx.handle.db
      .selectFrom("migration_reports")
      .select(["source_app", "mode", "plan"])
      .where("id", "=", body.reportId)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({ source_app: "mylar", mode: "preview" });
    expect(stored.plan).not.toContain("mylar-key");
  });

  it("hunts only wanted issues, preserves skips on discovery and requires a library match for downloaded issues", async () => {
    const db = dbCtx.handle.db;
    await ensureDefaultPolicies(db);
    await runtime.mode.setObserve(false);
    const preview = await app.inject({
      method: "POST", url: "/api/v1/migration/arr/preview", headers: { cookie },
      payload: { app: "mylar", url: donorUrl, apiKey: "mylar-key" },
    });
    const result = await app.inject({
      method: "POST", url: "/api/v1/migration/arr/apply", headers: { cookie },
      payload: { reportId: preview.json().reportId, apiKey: "mylar-key" },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().result).toMatchObject({ created: 1, failed: [] });
    const comics = new ComicRepository(db);
    const series = (await comics.listSeries())[0]!.identity_id;
    const [downloaded, wanted] = await comics.listIssues(series);
    const readiness = async () => (await sourceReadiness(db)).apps.find(row => row.app === "mylar")!.instances[0]!;
    expect((await readiness()).blockers).toEqual([{ code: "mylar_files_missing", count: 1 }]);
    const hunt = async () => (await collectHuntTargets(db, { type: "missing", domain: "comics" }, null, 50))
      .targets.map(row => row.resourceRef).sort();
    expect(await hunt()).toEqual([`comic-issue:${wanted!.identityId}`]);
    await comics.upsertIssue(series, { issueIdentifier: "2", monitored: false, title: "Keep me" });
    vi.spyOn(runtime.comicIssueSource, "listIssues").mockResolvedValue([
      { externalId: "4000-1", issueIdentifier: "001" },
      { externalId: "4000-2", issueIdentifier: "2" },
      { externalId: "4000-3", issueIdentifier: "3", title: "New arrival", storeDate: "2026-12-11" },
    ]);
    const known = await app.inject({ url: `/api/v1/comics/series/${series}/known-issues`, headers: { cookie } });
    expect(known.json()).toMatchObject({ status: "ok", inLibrary: 2, missing: [{ issueIdentifier: "3" }] });
    await syncComicSeriesMonitorSources(db, runtime.monitor, { seriesId: series });
    expect(await runtime.monitor.tick()).toMatchObject({ discovered: 3, acquired: 1 });
    const issues = await comics.listIssues(series);
    expect(issues).toHaveLength(3);
    expect(issues[1]).toMatchObject({ title: "Keep me", monitored: false });
    expect(issues[2]).toMatchObject({ title: "New arrival", monitored: true });
    expect(await hunt()).toEqual([`comic-issue:${issues[2]!.identityId}`]);

    const file = path.join(tmp, "100 Bullets 001.cbz");
    const zip = new AdmZip();
    zip.addFile("001.jpg", Buffer.from("page"));
    zip.addFile("ComicInfo.xml", Buffer.from("<ComicInfo><Series>100 Bullets</Series><Number>001</Number></ComicInfo>"));
    writeFileSync(path.join(tmp, "cvinfo"), "https://comicvine.gamespot.com/100-bullets/4050-6306/");
    const data = zip.toBuffer();
    writeFileSync(file, data);
    const asset = await new FileAssetRepository(db).upsertByPath({ path: file, sizeBytes: data.length });
    const exclusions = new AcquisitionExclusionRepository(db);
    const ref = `comic-issue:${downloaded!.identityId}`;
    await exclusions.record({ scopeType: "item", resourceRef: ref, title: "Keep", reason: "Owner choice", createdBy: "owner" });
    const evidence = await inspectExistingComic(file);
    expect(await db.transaction().execute(tx => registerExistingComic(tx, evidence!, asset.id)))
      .toBe(downloaded!.identityId);
    expect((await exclusions.list()).map(row => row.reason)).toEqual(["Owner choice"]);
    expect((await readiness()).ready).toBe(true);
    await db.updateTable("file_assets").set({ missing_since: new Date().toISOString() }).where("id", "=", asset.id).execute();
    expect((await readiness()).ready).toBe(false);
  });
});
