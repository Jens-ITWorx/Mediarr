import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { ComicRepository } from "@mediarr/comics";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/**
 * M23 composition acceptance: Comics compose the foundations end-to-end through the API + the
 * ONE durable job engine — identity graph, repository, archive/ComicInfo import, provider-degraded
 * metadata, wanted/attention — with NO comics-specific infrastructure and NO provider configured.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let comicsRoot: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-comics-e2e-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: new Date().toISOString() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: "0" }))
    .execute();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  comicsRoot = path.join(tmp, "media", "comics");
  mkdirSync(comicsRoot, { recursive: true });
}, 30_000);

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const api = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });

describe("Comics end-to-end (no provider configured)", () => {
  let seriesId: string;

  it.each([
    { role: "user" as const, observe: false, label: "viewer Normal" },
    { role: "user" as const, observe: true, label: "viewer Observe" },
    { role: "admin" as const, observe: true, label: "admin Observe" },
  ])("Wanted GET is read-only and sibling-scoped for $label", async ({ role, observe }) => {
    const db = dbCtx.handle.db;
    const repo = new ComicRepository(db);
    const settingKeys = ["runtime.denyAllSideEffects", "runtime.shadowObserve.since"];
    const originalSettings = await db
      .selectFrom("app_settings")
      .selectAll()
      .where("key", "in", settingKeys)
      .execute();
    const seriesA = await repo.createSeries({ title: `Read-only Wanted A ${role} ${observe}` });
    const seriesB = await repo.createSeries({ title: `Read-only Wanted B ${role} ${observe}` });
    const issueA = await repo.upsertIssue(seriesA, { issueIdentifier: "1", monitored: true });
    const issueB = await repo.upsertIssue(seriesB, { issueIdentifier: "2", monitored: false });
    try {
      let requestCookie = cookie;
      if (role === "user") {
        const username = `wanted-viewer-${observe ? "observe" : "normal"}`;
        await createUser(db, { username, password: "correct-horse-battery", role });
        const login = await app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: { username, password: "correct-horse-battery" },
        });
        expect(login.statusCode).toBe(200);
        expect(login.json().user.role).toBe("user");
        requestCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        expect(requestCookie).not.toBe(cookie);
      }
      const session = await app.inject({
        method: "GET",
        url: "/api/v1/auth/session",
        headers: { cookie: requestCookie },
      });
      expect(session.statusCode).toBe(200);
      expect(session.json().user.role).toBe(role);
      await runtime.mode.setObserve(observe);
      const mode = await app.inject({
        method: "GET",
        url: "/api/v1/operations/observe",
        headers: { cookie: requestCookie },
      });
      expect(mode.statusCode).toBe(200);
      expect(mode.json().observe).toBe(observe);
      await db
        .updateTable("comic_issues")
        .set({ wanted: 0, updated_at: "2020-01-01T00:00:00.000Z" })
        .where("identity_id", "=", issueA)
        .execute();
      await db
        .updateTable("comic_issues")
        .set({ wanted: 1, updated_at: "2020-01-02T00:00:00.000Z" })
        .where("identity_id", "=", issueB)
        .execute();
      const snapshot = async () => ({
        series: await db.selectFrom("comic_series").selectAll().orderBy("identity_id").execute(),
        issues: await db.selectFrom("comic_issues").selectAll().orderBy("identity_id").execute(),
        identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
        aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        physicalFiles: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
        plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
        operations: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        schedules: await db.selectFrom("job_schedules").selectAll().orderBy("name").execute(),
        leases: await db.selectFrom("resource_leases").selectAll().execute(),
        events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
        outbox: await db.selectFrom("outbox").selectAll().orderBy("id").execute(),
        settings: await db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
      });
      const before = await snapshot();
      const read = await app.inject({
        method: "GET",
        url: `/api/v1/comics/series/${seriesA}/wanted`,
        headers: { cookie: requestCookie },
      });
      expect(read.statusCode).toBe(200);
      expect(read.json().wanted).toMatchObject([
        { identityId: issueA, seriesIdentityId: seriesA, issueIdentifier: "1", wanted: true },
      ]);
      expect(read.json().wanted).toHaveLength(1);
      expect(await snapshot()).toEqual(before);
      expect(await repo.getIssue(issueA)).toMatchObject({ wanted: false });
      expect(await repo.getIssue(issueB)).toMatchObject({ wanted: true, monitored: false });
      const repeated = await app.inject({
        method: "GET",
        url: `/api/v1/comics/series/${seriesA}/wanted`,
        headers: { cookie: requestCookie },
      });
      expect(repeated.statusCode).toBe(200);
      expect(repeated.json()).toEqual(read.json());
      expect(await snapshot()).toEqual(before);
    } finally {
      await db.deleteFrom("app_settings").where("key", "in", settingKeys).execute();
      if (originalSettings.length)
        await db.insertInto("app_settings").values(originalSettings).execute();
      await db
        .deleteFrom("comic_issues")
        .where("series_identity_id", "in", [seriesA, seriesB])
        .execute();
      await db.deleteFrom("comic_series").where("identity_id", "in", [seriesA, seriesB]).execute();
      await db
        .deleteFrom("media_identities")
        .where("id", "in", [issueA, issueB, seriesA, seriesB])
        .execute();
    }
  });

  it("creates a series and issues via the API (identity graph)", async () => {
    const created = await api("POST", "/comics/series", { title: "Test Comic", startYear: 2020 });
    expect(created.statusCode).toBe(201);
    seriesId = created.json().id;
    await api("POST", `/comics/series/${seriesId}/issues`, { issueIdentifier: "1" });
    await api("POST", `/comics/series/${seriesId}/issues`, { issueIdentifier: "2" });

    const detail = await api("GET", `/comics/series/${seriesId}`);
    expect(detail.json().issues.map((i: { issueIdentifier: string }) => i.issueIdentifier)).toEqual(
      ["1", "2"]
    );

    const library = await api("GET", "/comics/series");
    const row = library
      .json()
      .series.find((item: { identity_id: string }) => item.identity_id === seriesId);
    expect(row).toMatchObject({ issueCount: 2, fileCount: 0, wantedCount: 2, nextStoreDate: null });
  });

  it("OM071: reports the soonest announced store date per series", async () => {
    const comics = new ComicRepository(dbCtx.handle.db);
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    await comics.upsertIssue(seriesId, { issueIdentifier: "3", storeDate: day(-7) });
    await comics.upsertIssue(seriesId, { issueIdentifier: "5", storeDate: day(14) });
    await comics.upsertIssue(seriesId, { issueIdentifier: "4", storeDate: day(3) });
    const library = await api("GET", "/comics/series");
    const row = library
      .json()
      .series.find((item: { identity_id: string }) => item.identity_id === seriesId);
    expect(row.nextStoreDate).toBe(day(3));
    await dbCtx.handle.db
      .deleteFrom("comic_issues")
      .where("series_identity_id", "=", seriesId)
      .where("issue_identifier", "in", ["3", "4", "5"])
      .execute();
  });

  it("reports wanted (monitored + missing) issues for the Hunt engine", async () => {
    const wanted = await api("GET", `/comics/series/${seriesId}/wanted`);
    expect(wanted.json().wanted.map((w: { issueIdentifier: string }) => w.issueIdentifier)).toEqual(
      ["1", "2"]
    );
  });

  it("enrich is a clean no-op when ComicVine is unconfigured (series stays usable)", async () => {
    const refresh = await api("POST", `/comics/series/${seriesId}/refresh`);
    expect(refresh.statusCode).toBe(200);
    expect(
      refresh.json().report.providersSkipped.map((p: { provider: string }) => p.provider)
    ).toContain("comicvine");
    // series unchanged + usable
    expect((await api("GET", `/comics/series/${seriesId}`)).json().series.title).toBe("Test Comic");
  });

  it("imports an existing on-disk CBZ via the durable library-scan job, clearing wanted", async () => {
    // an existing-library file with embedded ComicInfo for the same series
    const zip = new AdmZip();
    zip.addFile("001.jpg", Buffer.from("img"));
    zip.addFile(
      "ComicInfo.xml",
      Buffer.from(
        "<ComicInfo><Series>Test Comic</Series><Number>1</Number><Volume>2020</Volume></ComicInfo>"
      )
    );
    zip.writeZip(path.join(comicsRoot, "Test Comic 001.cbz"));

    const enqueued = await api("POST", "/comics/library-scan", { root: comicsRoot });
    expect(enqueued.statusCode).toBe(202);
    const jobId = enqueued.json().jobId as string;

    // wait for the durable job to complete
    const deadline = Date.now() + 15_000;
    let status = "";
    while (Date.now() < deadline) {
      const row = await dbCtx.handle.db
        .selectFrom("jobs")
        .select(["status"])
        .where("id", "=", jobId)
        .executeTakeFirst();
      status = row?.status ?? "";
      if (status === "succeeded" || status === "failed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(status).toBe("succeeded");

    // issue #1 now has a linked file and is no longer wanted; #2 still wanted
    const wanted = await api("GET", `/comics/series/${seriesId}/wanted`);
    expect(wanted.json().wanted.map((w: { issueIdentifier: string }) => w.issueIdentifier)).toEqual(
      ["2"]
    );
    const detail = await api("GET", `/comics/series/${seriesId}`);
    const issue1 = detail
      .json()
      .issues.find((i: { issueIdentifier: string }) => i.issueIdentifier === "1");
    expect(issue1.fileAssetId).toBeTruthy();

    const library = await api("GET", "/comics/series");
    const row = library
      .json()
      .series.find((item: { identity_id: string }) => item.identity_id === seriesId);
    expect(row).toMatchObject({ issueCount: 2, fileCount: 1, wantedCount: 1 });
  });

  it("refuses library scans outside registered comic roots without creating assets", async () => {
    const before = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();
    const jobId = await runtime.engine.enqueue("comics.library-scan", { root: tmp }, { maxAttempts: 1 });
    const deadline = Date.now() + 10000;
    let status = "";
    while (Date.now() < deadline) {
      status = (await runtime.engine.get(jobId))?.status ?? "";
      if (status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(status).toBe("failed");
    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual(before);
  });

  it("returns a non-destructive CBR->CBZ conversion PLAN (dry-run) without touching files", async () => {
    // a fake .cbr on disk
    const cbr = path.join(comicsRoot, "x.cbr");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    const res = await api("POST", "/comics/archive/convert-plan", { path: cbr });
    expect(res.json().plan.willConvert).toBe(true);
    expect(res.json().plan.requiresExternalTool).toBe(true);
  });
});

describe("ComicVine volume Add flow (provider mocked)", () => {
  it("requires an explicit exact candidate, persists its alias and selected facts", async () => {
    const fetchProvider = vi
      .spyOn(runtime.metadata, "fetchProvider")
      .mockImplementation(async (_key, lookup) => {
        if (lookup.aliasValue === "mediarr-volume-candidates")
          return {
            fields: {
              volumeCandidates: [
                {
                  id: "4050-18166",
                  title: "The Sandman",
                  year: 1989,
                  publisher: "DC Comics",
                  issueCount: 75,
                  coverUrl: "https://comicvine.example/cover.jpg",
                },
                {
                  id: "4050-99221",
                  title: "The Sandman",
                  year: 2018,
                  publisher: "DC Comics",
                  issueCount: 36,
                  coverUrl: null,
                },
              ],
            },
          };
        return {
          fields: {
            title: "The Sandman",
            publisher: "DC Comics",
            year: 2018,
            issueCount: 36,
            cover: "https://comicvine.example/cover.jpg",
          },
          aliases: [{ namespace: "comic", value: "4050-99221" }],
        };
      });
    try {
      const search = await api("GET", "/comics/volume-search?query=Sandman");
      expect(search.statusCode).toBe(200);
      expect(
        search
          .json()
          .candidates.map((candidate: { id: string; year: number }) => [
            candidate.id,
            candidate.year,
          ])
      ).toEqual([
        ["4050-18166", 1989],
        ["4050-99221", 2018],
      ]);
      const added = await api("POST", "/comics/series", {
        title: "The Sandman",
        comicVineId: "4050-99221",
        monitored: true,
      });
      expect(added.statusCode).toBe(201);
      const series = await new ComicRepository(dbCtx.handle.db).getSeries(added.json().id);
      expect(series).toMatchObject({
        title: "The Sandman",
        publisher: "DC Comics",
        start_year: 2018,
        total_issues: 36,
        cover_url: "https://comicvine.example/cover.jpg",
      });
      const alias = await dbCtx.handle.db
        .selectFrom("external_aliases")
        .selectAll()
        .where("identity_id", "=", added.json().id)
        .executeTakeFirst();
      expect(alias).toMatchObject({
        provider: "comicvine",
        namespace: "comic",
        value: "4050-99221",
      });
      expect(fetchProvider).toHaveBeenCalledTimes(2);
    } finally {
      fetchProvider.mockRestore();
    }
  });

  it("rejects malformed or unverified exact IDs before any series write", async () => {
    const before = await dbCtx.handle.db
      .selectFrom("comic_series")
      .select(({ fn }) => fn.countAll<number>().as("n"))
      .executeTakeFirst();
    const malformed = await api("POST", "/comics/series", {
      title: "Bad",
      comicVineId: "https://example.com",
    });
    expect(malformed.statusCode).toBe(400);
    const fetchProvider = vi
      .spyOn(runtime.metadata, "fetchProvider")
      .mockResolvedValue({ fields: { title: "Different volume" }, aliases: [] });
    try {
      const stale = await api("POST", "/comics/series", {
        title: "Sandman",
        comicVineId: "4050-18166",
      });
      expect(stale.statusCode).toBe(400);
    } finally {
      fetchProvider.mockRestore();
    }
    const after = await dbCtx.handle.db
      .selectFrom("comic_series")
      .select(({ fn }) => fn.countAll<number>().as("n"))
      .executeTakeFirst();
    expect(after?.n).toBe(before?.n);
  });
});
