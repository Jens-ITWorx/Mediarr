import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { ComicRepository } from "@mediarr/comics";
import { FileAssetRepository } from "@mediarr/domain";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("weekly comic monitoring [$name]", ({ create }) => {
  let ctx: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>;
  let directory: string, cookie: string, series: string, issue: string;
  const input = { expectedMonitored: true, expectedSeriesMonitored: true, monitored: false };
  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-comic-weekly-"));
    ctx = await create();
    runtime = createRuntime(ctx.handle.db, { dataDir: directory });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }),
      dbHandle: ctx.handle, runtime, webDistDir: path.join(directory, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "fixture-comic-weekly-strong" } });
    expect(setup.statusCode, setup.body).toBe(200);
    cookie = `mediarr_session=${setup.cookies.find(row => row.name === "mediarr_session")!.value}`;
    const comics = new ComicRepository(ctx.handle.db);
    series = await comics.createSeries({ title: "Weekly fixture" });
    issue = await comics.upsertIssue(series, { issueIdentifier: "1", title: "Weekly issue", storeDate: "2026-11-04" });
    await runtime.mode.setObserve(false);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close(); await runtime?.stop(); await ctx?.cleanup();
    if (directory && path.dirname(path.resolve(directory)) === path.resolve(tmpdir()) && path.basename(directory).startsWith("mediarr-comic-weekly-"))
      rmSync(directory, { recursive: true, force: true });
  });
  const change = (body = input, parent = series) => app.inject({ method: "PATCH", url: `/api/v1/comics/series/${parent}/issues/${issue}/monitoring`, headers: { cookie }, payload: body });
  const pull = () => app.inject({ url: "/api/v1/comics/pull?start=2026-11-02&end=2026-11-08", headers: { cookie } });
  const row = () => ctx.handle.db.selectFrom("comic_issues").selectAll().where("identity_id", "=", issue).executeTakeFirstOrThrow();

  it("reads bounded current monitoring and approved artwork without changing library state", async () => {
    await ctx.handle.db.insertInto("metadata_fields").values({ identity_id: issue, field: "cover", value: JSON.stringify("https://comicvine.gamespot.com/a/fixture.jpg"), source_provider: "manual", source_id: null,
      fetched_at: "2026-11-07T00:00:00Z", confidence: 1, locked: 0, locked_at: null, stale: 0 }).execute();
    const before = await row();
    await runtime.mode.setObserve(true);
    const result = await pull();
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().entries).toEqual([expect.objectContaining({ id: issue, parentId: series,
      monitoring: { issue: true, series: true, effective: true }, posterUrl: `/api/v1/artwork/poster/${issue}`, posterSource: "issue", requiresFileReview: false })]);
    expect(await row()).toEqual(before);
    expect((await app.inject({ url: "/api/v1/comics/pull?start=2026-11-02&end=2026-11-10", headers: { cookie } })).statusCode).toBe(400);
  });
  it("changes only the reviewed preference, preserving files and prior Wanted approval", async () => {
    const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: "/fixture/weekly.cbz", sizeBytes: 50 });
    await new ComicRepository(ctx.handle.db).linkIssueFile(issue, file.id);
    await ctx.handle.db.updateTable("file_assets").set({ missing_since: "2026-11-07T00:00:00Z" }).where("id", "=", file.id).execute();
    const before = await row();
    expect((await pull()).json().entries[0].requiresFileReview).toBe(true);
    const skipped = await change();
    expect(skipped.statusCode, skipped.body).toBe(200);
    expect(skipped.json()).toMatchObject({ ok: true, issueId: issue, seriesId: series, monitored: false,
      monitoring: { issue: false, series: true, effective: false } });
    const followed = await change({ ...input, expectedMonitored: false, monitored: true });
    expect(followed.statusCode, followed.body).toBe(200);
    expect(await row()).toMatchObject({ monitored: 1, wanted: before.wanted, file_asset_id: before.file_asset_id });
    expect((await pull()).json().entries[0].requiresFileReview).toBe(true);
  });
  it("preserves parent suppression and refuses stale or foreign parent snapshots", async () => {
    const other = await new ComicRepository(ctx.handle.db).createSeries({ title: "Other" });
    expect((await change(input, other)).statusCode).toBe(404);
    expect((await change({ ...input, expectedMonitored: false })).statusCode).toBe(409);
    await new ComicRepository(ctx.handle.db).setSeriesMonitored(series, false);
    expect((await change()).statusCode).toBe(409);
    const saved = await change({ ...input, expectedSeriesMonitored: false });
    expect(saved.statusCode, saved.body).toBe(200);
    const followed = await change({ expectedMonitored: false, expectedSeriesMonitored: false, monitored: true });
    expect(followed.json().monitoring).toEqual({ issue: true, series: false, effective: false });
    expect((await pull()).json().entries[0].monitoring).toEqual({ issue: true, series: false, effective: false });
  });
  it("fails closed for Observe, missing policy and revoked administrator permission", async () => {
    await runtime.mode.setObserve(true);
    expect((await change()).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    await ctx.handle.db.deleteFrom("app_settings").where("key", "=", "runtime.denyAllSideEffects").execute();
    expect([403, 503]).toContain((await change()).statusCode);
    await runtime.mode.setObserve(false);
    await ctx.handle.db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
    expect((await change()).statusCode).toBe(403);
    expect((await row()).monitored).toBe(1);
  });
  it("keeps parent monitoring under the same current authority fence", async () => {
    const update = () => app.inject({ method: "PUT", url: `/api/v1/comics/series/${series}/monitored`, headers: { cookie }, payload: { monitored: false } });
    await runtime.mode.setObserve(true);
    expect((await update()).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const deny = vi.spyOn(runtime, "authorizeDatabaseMutation").mockResolvedValueOnce(null);
    expect((await update()).statusCode).toBe(503);
    deny.mockRestore();
    expect((await pull()).json().entries[0].monitoring.series).toBe(true);
    const result = await update();
    expect(result.statusCode, result.body).toBe(200);
    expect((await pull()).json().entries[0].monitoring).toEqual({ issue: true, series: false, effective: false });
  });
  it.each(["policy", "role", "session"])("rolls back when %s authority changes while brokering the write", async what => {
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementationOnce(async trx => {
      if (what === "policy") await trx.updateTable("app_settings").set({ value: "1" }).where("key", "=", "runtime.denyAllSideEffects").execute();
      else if (what === "role") await trx.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      else await trx.deleteFrom("sessions").execute();
      return null;
    });
    expect([403, 503]).toContain((await change()).statusCode);
    expect((await row()).monitored).toBe(1);
    expect((await ctx.handle.db.selectFrom("users").select("role").where("username", "=", "admin").executeTakeFirstOrThrow()).role).toBe("admin");
  });
});
