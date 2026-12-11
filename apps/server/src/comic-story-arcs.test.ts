import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicRepository } from "@mediarr/comics";
import { FileAssetRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-arcs-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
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
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("comic story arcs", () => {
  it("requires explicit reviewed Wanted evidence before presenting a recorded-missing file as searchable", async () => {
    const db = dbCtx.handle.db;
    const comics = new ComicRepository(db);
    const series = await comics.createSeries({ title: "Recorded missing arc fixture", monitored: true });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const asset = await new FileAssetRepository(db).upsertByPath({ path: path.join(tmp, "missing-arc.cbz"), sizeBytes: 1 });
    await db.updateTable("file_assets").set({ missing_since: "2026-11-07T00:00:00.000Z" }).where("id", "=", asset.id).execute();
    await db.updateTable("comic_issues").set({ file_asset_id: asset.id, wanted: 0 }).where("identity_id", "=", issue).execute();
    await runtime.mode.setObserve(false);
    const created = await app.inject({ method: "POST", url: "/api/v1/comics/arcs", headers: { cookie }, payload: {
      name: "Recorded missing arc", members: [{ seriesTitle: "Recorded missing arc fixture", issueIdentifier: "1" }],
    } });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().members[0]).toMatchObject({ issueId: issue, state: "needs_review" });
    await db.updateTable("comic_issues").set({ wanted: 1 }).where("identity_id", "=", issue).execute();
    const response = await app.inject({ url: `/api/v1/comics/arcs/${created.json().id}`, headers: { cookie } });
    expect(response.json().members[0]).toMatchObject({ issueId: issue, state: "wanted" });
    await app.inject({ method: "DELETE", url: `/api/v1/comics/arcs/${created.json().id}`, headers: { cookie }, payload: { confirmationName: "Recorded missing arc" } });
  });
  it("keeps duplicate volume titles and normalized issue identifiers ambiguous instead of choosing an identity", async () => {
    const comics = new ComicRepository(dbCtx.handle.db);
    const series = await comics.createSeries({ title: "Ambiguous number fixture", monitored: true });
    await comics.upsertIssue(series, { issueIdentifier: "1" });
    await comics.upsertIssue(series, { issueIdentifier: "001" });
    const uniqueId = await comics.upsertIssue(series, { issueIdentifier: "2" });
    await comics.createSeries({ title: "Reboot fixture", monitored: true });
    await comics.createSeries({ title: "Reboot fixture", monitored: true });
    await runtime.mode.setObserve(false);
    const created = await app.inject({ method: "POST", url: "/api/v1/comics/arcs", headers: { cookie }, payload: {
      name: "Ambiguity fixture", members: [
        { seriesTitle: "Ambiguous number fixture", issueIdentifier: "1" },
        { seriesTitle: "Reboot fixture", issueIdentifier: "1" },
        { seriesTitle: "Ambiguous number fixture", issueIdentifier: "2" },
      ],
    } });
    expect(created.statusCode, created.body).toBe(201);
    const response = await app.inject({ url: `/api/v1/comics/arcs/${created.json().id}`, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().members).toEqual([
      expect.objectContaining({ position: 0, state: "ambiguous", seriesId: series, issueId: null }),
      expect.objectContaining({ position: 1, state: "ambiguous", seriesId: null, issueId: null }),
      expect.objectContaining({ position: 2, state: "wanted", seriesId: series, issueId: uniqueId }),
    ]);
    await app.inject({ method: "DELETE", url: `/api/v1/comics/arcs/${created.json().id}`, headers: { cookie }, payload: { confirmationName: "Ambiguity fixture" } });
  });
  it("tracks an event across series, resolving members against the library, gated by mode", async () => {
    const comics = new ComicRepository(dbCtx.handle.db);
    const series = await comics.createSeries({ title: "Arc Series", monitored: true });
    await comics.upsertIssue(series, { issueIdentifier: "1" });
    const body = {
      name: "Crossover Event",
      members: [
        { seriesTitle: "arc series", issueIdentifier: "1" },
        { seriesTitle: "Other Title", issueIdentifier: "7" },
      ],
    };
    await runtime.mode.setObserve(true);
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/comics/arcs",
      headers: { cookie },
      payload: body,
    });
    expect(denied.statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/comics/arcs",
      headers: { cookie },
      payload: body,
    });
    expect(created.statusCode, created.body).toBe(201);
    const arc = created.json();
    expect(arc.members.map((m: { state: string }) => m.state)).toEqual([
      "wanted",
      "not_in_library",
    ]);
    const list = await app.inject({ url: "/api/v1/comics/arcs", headers: { cookie } });
    expect(list.json().arcs).toEqual([
      expect.objectContaining({ name: "Crossover Event", members: 2 }),
    ]);
    const wrong = await app.inject({
      method: "DELETE",
      url: `/api/v1/comics/arcs/${arc.id}`,
      headers: { cookie },
      payload: { confirmationName: "nope" },
    });
    expect(wrong.statusCode).toBe(409);
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/v1/comics/arcs/${arc.id}`,
      headers: { cookie },
      payload: { confirmationName: "Crossover Event" },
    });
    expect(removed.statusCode).toBe(200);
    expect((await comics.listIssues(series)).length).toBe(1); // issues are untouched
  });
});
