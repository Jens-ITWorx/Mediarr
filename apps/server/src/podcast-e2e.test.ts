import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * M38 composition: subscribing to a podcast feed creates the show on the identity graph + a SHARED
 * MonitorableSource (kind "podcast"); the ONE monitor.tick then discovers episodes into the domain
 * — no PodcastScheduler. (Enclosure download → Media Truth → journaled import is covered end-to-end
 * in @mediarr/podcasts; here we prove the runtime wiring.)
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let feedServer: Server;
let feedBase: string;

const FEED = `<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" version="2.0"><channel>
  <title>Test Cast</title><itunes:author>Tester</itunes:author>
  <item><title>Ep One</title><guid>ep-1</guid><pubDate>Mon, 03 Mar 2024 10:00:00 GMT</pubDate><enclosure url="ENC/ep1.mp3" length="1" type="audio/mpeg"/><itunes:duration>10:00</itunes:duration></item>
  <item><title>Ep Two</title><guid>ep-2</guid><pubDate>Tue, 04 Mar 2024 10:00:00 GMT</pubDate><enclosure url="ENC/ep2.mp3" length="1" type="audio/mpeg"/><itunes:duration>12:00</itunes:duration></item>
</channel></rss>`;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-pod-e2e-"));
  feedServer = createServer((_req, res) => res.writeHead(200, { "content-type": "application/rss+xml" }).end(FEED.replace(/ENC/g, feedBase)));
  await new Promise<void>((r) => feedServer.listen(0, "127.0.0.1", r));
  feedBase = `http://127.0.0.1:${(feedServer.address() as { port: number }).port}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error", MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: { allowPrivateHosts: ["127.0.0.1"] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  feedServer.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("podcast subscribe → shared monitor → episodes", () => {
  it("creates a show + a podcast MonitorableSource and discovers episodes via monitor.tick", async () => {
    const sub = await app.inject({ method: "POST", url: "/api/v1/podcasts", headers: { cookie }, payload: { feedUrl: `${feedBase}/feed.xml`, retentionKeepRecent: 5, backfill: true } });
    expect(sub.statusCode).toBe(201);
    const { showId, sourceId, episodesInFeed } = sub.json();
    expect(episodesInFeed).toBe(2);

    // a SHARED monitorable_source of kind podcast was created (no comics/podcast-specific scheduler)
    const source = await dbCtx.handle.db.selectFrom("monitorable_sources").selectAll().where("id", "=", sourceId).executeTakeFirst();
    expect(source?.kind).toBe("podcast");
    expect(source?.identity_ref).toBe(showId);

    // drive the ONE monitor loop — it discovers feed items into podcast_episodes on the identity graph
    for (let i = 0; i < 5; i++) {
      const r = await runtime.monitor.tick();
      if (!r.sourceId) break;
    }
    const detail = await app.inject({ method: "GET", url: `/api/v1/podcasts/${showId}`, headers: { cookie } });
    const episodes = detail.json().episodes as { guid: string }[];
    expect(episodes.map((e) => e.guid).sort()).toEqual(["ep-1", "ep-2"]);
  });
});
