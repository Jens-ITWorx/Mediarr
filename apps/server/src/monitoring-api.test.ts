import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { DiscoverRequest, DiscoverResult, MonitorProvider } from "@mediarr/monitoring";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

class TestFeed implements MonitorProvider {
  readonly key = "test-feed";
  readonly kinds = ["podcast", "feed"];
  items: { externalId: string; title: string; publishedAt: string; metadata?: Record<string, unknown> }[] = [
    { externalId: "v1", title: "Episode One", publishedAt: "2026-01-01" },
    { externalId: "v2", title: "Bonus Podcast", publishedAt: "2026-01-02" },
  ];
  async discover(req: DiscoverRequest): Promise<DiscoverResult> {
    const ordered = [...this.items];
    const start = req.cursor?.lastExternalId ? ordered.findIndex((i) => i.externalId === req.cursor!.lastExternalId) + 1 : 0;
    const fresh = ordered.slice(start, start + req.limit);
    const newest = fresh.at(-1) ?? null;
    return { items: fresh, cursor: newest ? { lastExternalId: newest.externalId, lastPublishedAt: newest.publishedAt } : (req.cursor ?? {}) };
  }
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-mon-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  runtime.registerMonitorProvider(new TestFeed());
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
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

describe("M26 — MonitorableSource API", () => {
  it("creates a review-mode source; a tick queues items for review with filter reasons", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/monitor/sources",
      headers: { cookie },
      payload: {
        kind: "podcast",
        provider: "test-feed",
        locator: "http://feed.example/rss",
        label: "My Show",
        mode: "review",
        filter: { titleExcludes: ["Podcast"] },
      },
    });
    expect(create.statusCode).toBe(201);
    const sourceId = create.json().id;

    const list = await app.inject({ method: "GET", url: "/api/v1/monitor/sources?kind=podcast", headers: { cookie } });
    expect(list.json().sources).toHaveLength(1);
    expect(list.json().sources[0].mode).toBe("review");

    // run one tick (drives the single machinery)
    const tick = await app.inject({ method: "POST", url: "/api/v1/monitor/tick", headers: { cookie } });
    expect(tick.json().discovered).toBe(2);

    // v1 -> review; v2 "Bonus Podcast" -> skipped by filter
    const reviewItems = await app.inject({
      method: "GET",
      url: `/api/v1/monitor/sources/${sourceId}/items?state=review`,
      headers: { cookie },
    });
    expect(reviewItems.json().items.map((i: { externalId: string }) => i.externalId)).toEqual(["v1"]);
    const skipped = await app.inject({
      method: "GET",
      url: `/api/v1/monitor/sources/${sourceId}/items?state=skipped`,
      headers: { cookie },
    });
    expect(skipped.json().items[0].externalId).toBe("v2");
    expect(skipped.json().items[0].reason).toContain("excluded");
  });

  it("accepts a reviewed item and supports pause/resume + backfill request", async () => {
    const sources = await app.inject({ method: "GET", url: "/api/v1/monitor/sources", headers: { cookie } });
    const sourceId = sources.json().sources[0].id;
    const review = await app.inject({ method: "GET", url: `/api/v1/monitor/sources/${sourceId}/items?state=review`, headers: { cookie } });
    const itemId = review.json().items[0].id;

    const accept = await app.inject({
      method: "POST",
      url: `/api/v1/monitor/items/${itemId}/decision`,
      headers: { cookie },
      payload: { decision: "accept" },
    });
    expect(accept.json().state).toBe("accepted");

    const pause = await app.inject({
      method: "POST",
      url: `/api/v1/monitor/sources/${sourceId}/pause`,
      headers: { cookie },
      payload: { paused: true },
    });
    expect(pause.statusCode).toBe(200);
    const afterPause = await app.inject({ method: "GET", url: "/api/v1/monitor/sources", headers: { cookie } });
    expect(afterPause.json().sources[0].paused).toBe(true);

    const backfill = await app.inject({
      method: "POST",
      url: `/api/v1/monitor/sources/${sourceId}/backfill`,
      headers: { cookie },
      payload: { kind: "newest", count: 25 },
    });
    expect(backfill.statusCode).toBe(200);
    const row = await dbCtx.handle.db.selectFrom("monitorable_sources").select("backfill_state").where("id", "=", sourceId).executeTakeFirstOrThrow();
    expect(JSON.parse(row.backfill_state!).request).toEqual({ kind: "newest", count: 25 });
  });

  it("registers monitor.tick in the job catalog (one loop for all domains)", async () => {
    expect(runtime.engine.hasHandler("monitor.tick")).toBe(true);
  });
});
