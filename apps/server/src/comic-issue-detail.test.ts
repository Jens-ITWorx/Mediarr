import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { ComicRepository } from "@mediarr/comics";
import { FileAssetRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects())
  describe(`Comic issue detail [${dialect.name}]`, () => {
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let cleanup: () => Promise<void>;
    let dir: string;
    let cookie: string;
    let series: string;
    let otherSeries: string;
    let issue: string;
    let unlinked: string;
    let assetId: string;
    let db: Awaited<ReturnType<typeof dialect.create>>["handle"]["db"];
    beforeAll(async () => {
      const ctx = await dialect.create();
      db = ctx.handle.db;
      cleanup = ctx.cleanup;
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-comic-detail-"));
      runtime = createRuntime(db, { dataDir: dir });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "none"),
      });
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const repo = new ComicRepository(db);
      series = await repo.createSeries({ title: "Fixture series" });
      otherSeries = await repo.createSeries({ title: "Other series" });
      issue = await repo.upsertIssue(series, {
        issueIdentifier: "Annual 2",
        title: "Annual title",
        coverDate: "2020-01-01",
      });
      unlinked = await repo.upsertIssue(series, { issueIdentifier: "3", title: "No file" });
      const asset = await new FileAssetRepository(db).upsertByPath({
        path: "/synthetic/not-a-real-file/annual.cbz",
        sizeBytes: 123456,
      });
      assetId = asset.id;
      await db
        .updateTable("file_assets")
        .set({ verified_at: null })
        .where("id", "=", asset.id)
        .execute();
      await repo.linkIssueFile(issue, asset.id);
    });
    afterAll(async () => {
      await runtime?.stop();
      await app?.close();
      await cleanup?.();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    const get = (seriesId: string, issueId: string) =>
      app.inject({
        method: "GET",
        url: `/api/v1/comics/series/${seriesId}/issues/${issueId}`,
        headers: { cookie },
      });
    it("exposes current issue disk sizes without promoting unknown or missing assets", async () => {
      const detail = async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/comics/series/${series}`, headers: { cookie } });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().issues as { identityId: string; sizeBytes?: number | null }[];
      };
      const before = await db.selectFrom("comic_issues").selectAll().execute();
      const rows = await detail();
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.identityId === issue)?.sizeBytes).toBe(123456);
      expect(rows.find((row) => row.identityId === unlinked)?.sizeBytes).toBe(0);
      expect(await db.selectFrom("comic_issues").selectAll().execute()).toEqual(before);
      try {
        await db.updateTable("file_assets").set({ size_bytes: -1 }).where("id", "=", assetId).execute();
        expect((await detail()).find((row) => row.identityId === issue)?.sizeBytes).toBeNull();
        await db.updateTable("file_assets").set({ size_bytes: 0 }).where("id", "=", assetId).execute();
        expect((await detail()).find((row) => row.identityId === issue)?.sizeBytes).toBe(0);
        await db.updateTable("file_assets").set({ size_bytes: 123456, missing_since: "2026-01-01T00:00:00.000Z" }).where("id", "=", assetId).execute();
        expect((await detail()).find((row) => row.identityId === issue)?.sizeBytes).toBe(0);
      } finally {
        await db.updateTable("file_assets").set({ size_bytes: 123456, missing_since: null }).where("id", "=", assetId).execute();
      }
    });
    it("opens actual issue metadata and explicitly recorded file evidence in Observe", async () => {
      await runtime.mode.setObserve(true);
      const response = await get(series, issue);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().issue).toMatchObject({
        identityId: issue,
        title: "Annual title",
        issueIdentifier: "Annual 2",
        coverDate: "2020-01-01",
        availability: "registered",
        file: {
          path: "/synthetic/not-a-real-file/annual.cbz",
          sizeBytes: 123456,
          verifiedAt: null,
          missingSince: null,
        },
      });
      await db
        .updateTable("file_assets")
        .set({ missing_since: "2026-01-01T00:00:00.000Z" })
        .where("id", "=", assetId)
        .execute();
      expect((await get(series, issue)).json().issue.availability).toBe("recorded-missing");
      expect((await get(series, unlinked)).json().issue).toMatchObject({
        availability: "unlinked",
        file: null,
      });
    });
    it("derives series availability from current asset evidence while keeping reviewed Wanted separate", async () => {
      await db.updateTable("file_assets").set({ missing_since: null }).where("id", "=", assetId).execute();
      await db.updateTable("comic_issues").set({ wanted: 0 }).where("identity_id", "=", issue).execute();
      const list = async () => {
        const response = await app.inject({ method: "GET", url: "/api/v1/comics/series", headers: { cookie } });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().series.find((row: { identity_id: string }) => row.identity_id === series);
      };
      const detail = async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/comics/series/${series}`, headers: { cookie } });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().issues.find((row: { identityId: string }) => row.identityId === issue);
      };
      expect(await list()).toMatchObject({ fileCount: 1, wantedCount: 1 });
      expect(await detail()).toMatchObject({ availability: "registered", fileAssetId: assetId, wanted: false });
      await db.updateTable("file_assets").set({ missing_since: "2026-01-01T00:00:00.000Z" }).where("id", "=", assetId).execute();
      expect(await list()).toMatchObject({ fileCount: 0, wantedCount: 1 });
      expect(await detail()).toMatchObject({ availability: "recorded-missing", fileAssetId: assetId, wanted: false });
      await db.updateTable("comic_issues").set({ wanted: 1 }).where("identity_id", "=", issue).execute();
      expect(await list()).toMatchObject({ fileCount: 0, wantedCount: 2 });
      expect(await detail()).toMatchObject({ availability: "recorded-missing", fileAssetId: assetId, wanted: true });
      await db.updateTable("file_assets").set({ missing_since: null }).where("id", "=", assetId).execute();
      expect(await list()).toMatchObject({ fileCount: 1, wantedCount: 1 });
    });
    it("rejects nonexistent issues and series mismatches without modifying issue state", async () => {
      const before = await db.selectFrom("comic_issues").selectAll().execute();
      expect((await get(otherSeries, issue)).statusCode).toBe(404);
      expect((await get(series, "missing")).statusCode).toBe(404);
      expect(await db.selectFrom("comic_issues").selectAll().execute()).toEqual(before);
    });
  });
