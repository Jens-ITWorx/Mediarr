import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * §39 — large-library performance on the paths the UI actually uses.
 *
 * The failure this guards against is not "slow": it is a read path that materializes the whole
 * library to serve one page. That works fine on the 25-row fixture in library-pagination.test.ts and
 * falls over on a real collection, which is exactly when nobody can afford it to. So this seeds a
 * library an order of magnitude past the fixtures and asserts BOTH properties that matter — the
 * response is bounded, and the time does not scale with the library.
 */

const MOVIES = 10_000;

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-libscale-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 5_000, dataDir: tmp });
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

  // Bulk-insert directly: the repositories are exercised elsewhere, and this test is about the READ
  // path. Chunked so the SQL variable limit is not the thing under test either.
  const now = nowIso();
  const rows = Array.from({ length: MOVIES }, (_, i) => {
    const title = `Movie ${String(i).padStart(6, "0")}`;
    return {
      identity_id: `identity-${String(i).padStart(6, "0")}`,
      title,
      sort_title: title.toLowerCase(),
      year: 1970 + (i % 55),
      status: "released" as const,
      monitored: 1,
      monitor_policy: null,
      representation_profile_id: null,
      added_at: now,
      updated_at: now,
    };
  });
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values(
        chunk.map((r) => ({
          id: r.identity_id,
          kind: "movie",
          created_at: now,
          updated_at: now,
        })) as never
      )
      .execute();
    await dbCtx.handle.db
      .insertInto("movies")
      .values(chunk as never)
      .execute();
  }
}, 300_000);

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe(`library read paths at ${MOVIES.toLocaleString()} movies`, () => {
  it("returns a BOUNDED page and an accurate total", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/movies?limit=50&offset=0",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ movies: unknown[]; total: number }>();
    // The page is what was asked for — not the library with a slice applied in the client.
    expect(body.movies).toHaveLength(50);
    expect(body.total).toBe(MOVIES);
  });

  it("serves a page from the far end as fast as one from the near end", async () => {
    // If the handler loaded everything and sliced, the deep page would cost the same as the whole
    // library every time. Comparing the two ends is what catches that, not an absolute threshold.
    const time = async (offset: number): Promise<number> => {
      const start = performance.now();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/movies?limit=50&offset=${offset}`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ movies: unknown[] }>().movies).toHaveLength(50);
      return performance.now() - start;
    };
    await time(0); // warm
    const near = Math.min(await time(0), await time(0));
    const far = Math.min(await time(MOVIES - 50), await time(MOVIES - 50));
    // Generous ratio: the point is "does not scale with the library", not a microbenchmark.
    expect(far).toBeLessThan(Math.max(near * 12, 750));
  }, 60_000);

  it("keeps a single page well under a second", async () => {
    const start = performance.now();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/movies?limit=100&offset=5000",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(performance.now() - start).toBeLessThan(1000);
  }, 30_000);

  it("does not let a caller ask for the entire library in one response", async () => {
    // An unbounded limit is a denial-of-service against the operator's own instance.
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/movies?limit=100000",
      headers: { cookie },
    });
    if (res.statusCode === 200) {
      expect(res.json<{ movies: unknown[] }>().movies.length).toBeLessThanOrEqual(1000);
    } else {
      expect(res.statusCode).toBe(400);
    }
  });
});
