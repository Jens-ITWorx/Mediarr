import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ExtractorError, type DiscoveredMedia, type ExtractorProvider } from "@mediarr/creator";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 306 — a Vimeo channel subscription runs through the one monitor loop. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const listed: string[] = [];

const item = (id: string, url: string): DiscoveredMedia => ({
  providerMediaId: id,
  title: `Clip ${id}`,
  url,
  publishedAt: "2026-05-01T00:00:00Z",
  durationSeconds: 120,
  contentKind: "video",
  liveStatus: "none",
  channelId: "user123",
  channelName: "Vimeo Maker",
  thumbnailUrl: null,
});

const extractor: ExtractorProvider = {
  key: "yt-dlp",
  capabilities: async () => ({
    reachable: true,
    version: "test",
    supportsFlatPlaylist: true,
    supportsFormatSelection: true,
    supportsSubtitles: true,
    supportsSponsorBlock: true,
  }),
  listSource: async (locator) => {
    listed.push(locator);
    // the second entry points off-site: it must never reach the extractor
    return [item("111", "https://vimeo.com/111"), item("evil", "https://evil.example/x.mp4")];
  },
  probe: async () => {
    throw new Error("not used");
  },
  download: async () => {
    throw new ExtractorError("temporarily-unavailable", "fixture ends before media import");
  },
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-creator-generic-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: [] },
    creatorExtractor: extractor,
  });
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
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const subscribe = (url: string) =>
  app.inject({
    method: "POST",
    url: "/api/v1/creators/subscribe",
    headers: { cookie },
    payload: {
      url,
      futureMode: "auto",
      initialHistory: { kind: "all" },
      representation: "archive",
    },
  });

describe("generic-site channel subscription", () => {
  it("subscribes, discovers only same-site items and records them under the site provider", async () => {
    const res = await subscribe("https://vimeo.com/channels/maker?utm=x");
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ kind: "creator", provider: "vimeo" });
    expect((await subscribe("https://vimeo.com/channels/maker")).json()).toMatchObject({
      existed: true,
    });
    await runtime.monitor.runBackfill(res.json().sourceId as string);
    for (let i = 0; i < 6; i++) if (!(await runtime.monitor.tick()).sourceId) break;
    expect(listed[0]).toBe("https://vimeo.com/channels/maker");
    const media = await dbCtx.handle.db
      .selectFrom("creator_media")
      .select(["provider", "provider_media_id", "url"])
      .execute();
    expect(media).toEqual([
      { provider: "vimeo", provider_media_id: "111", url: "https://vimeo.com/111" },
    ]);
    const creators = await dbCtx.handle.db.selectFrom("creators").select(["provider"]).execute();
    expect(creators).toEqual([{ provider: "vimeo" }]);
  });

  it("still rejects a single item and an unknown site", async () => {
    expect((await subscribe("https://vimeo.com/123456789")).statusCode).toBe(400);
    expect((await subscribe("https://example.org/channel")).statusCode).toBe(400);
  });
});
