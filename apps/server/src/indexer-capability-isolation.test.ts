import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { expect, it } from "vitest";
import { createIndexerServices } from "./routes/indexers.js";

it("isolates rate-limited caps from healthy search on the same origin and still opens the circuit on repeated 5xx", async () => {
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const requests: string[] = [];
  let onSlowCapabilities: (() => void) | undefined;
  // HTTP-date keeps the pre-fix reproduction fast while exercising a six-hour hold.
  const retryAfter = new Date(Date.now() + 6 * 60 * 60 * 1000).toUTCString();
  const upstream = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture");
    const mode = url.searchParams.get("t");
    requests.push(`${url.pathname}:${mode}`);
    if (url.pathname.startsWith("/limited-")) {
      res.writeHead(429, { "retry-after": retryAfter }).end();
    } else if (url.pathname === "/unavailable/api" && onSlowCapabilities) {
      onSlowCapabilities();
    } else if (url.pathname === "/unavailable/api") {
      res.writeHead(503).end();
    } else if (mode === "caps") {
      res.end('<caps><searching><search available="yes" /></searching></caps>');
    } else {
      res.end('<rss><channel><item><title>Exact Film 2026 1080p</title><guid>film</guid><size>20000000</size><link>magnet:?xt=urn:btih:abc</link></item></channel></rss>');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const limited = ["limited-1", "limited-2", "limited-3", "limited-4"];
    const ids = [...limited, "healthy", "unavailable"];
    const stamp = new Date().toISOString();
    await db.insertInto("indexers").values(ids.map((id) => ({
      id, name: id, url: `${origin}/${id}/api`, api_key: "fixture-only",
      protocol: "torznab", enabled: 1, priority: 1, categories: "[]", settings: "{}",
      definition_id: null, request_delay_ms: null, rate_limit_per_hour: null,
      query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null,
      seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null,
      created_at: stamp, updated_at: stamp,
    }))).execute();
    const rows = await db.selectFrom("indexers").selectAll().execute();
    const services = createIndexerServices(db, { allowPrivateHosts: ["127.0.0.1"] });
    const row = (id: string) => rows.find((candidate) => candidate.id === id)!;
    await Promise.all(rows.map((candidate) => services.clientFor(candidate)));
    const intent = { title: "Exact Film", year: 2026, domain: "movie", granularity: "item" } as const;
    const inputs = [...limited, "healthy"].map(row);
    const first = await services.planner.search(intent, inputs, { fresh: true });
    expect(first.groups.map((group) => group.sources.map((source) => source.indexerId))).toEqual([["healthy"]]);
    expect(first.plan.map((entry) => entry.indexerId)).toEqual([...limited, "healthy"]);
    for (const id of limited) {
      const skipped = first.plan.find((entry) => entry.indexerId === id)?.skipped;
      expect(skipped?.code).toBe("rate_limited");
      expect(Date.parse(skipped!.retryAt!)).toBeGreaterThanOrEqual(Date.parse(retryAfter) - 1000);
      expect(requests.filter((request) => request === `/${id}/api:caps`)).toHaveLength(1);
    }
    requests.length = 0;
    const second = await services.planner.search(intent, inputs, { fresh: true });
    expect(second.groups).toHaveLength(1);
    expect(requests).toEqual(["/healthy/api:search"]);

    const controller = new AbortController();
    const started = new Promise<void>((resolve) => { onSlowCapabilities = resolve; });
    const pending = services.planner.search(intent, [row("unavailable")], { fresh: true, signal: controller.signal });
    await started;
    controller.abort();
    const cancelled = await pending;
    expect(cancelled.outcome).toBe("cancelled");
    expect(cancelled.plan[0]?.skipped?.reason).toBe("search cancelled");
    expect(requests).toEqual(["/healthy/api:search", "/unavailable/api:caps"]);
    onSlowCapabilities = undefined;
    requests.length = 0;

    const unavailable = await services.clientFor(row("unavailable"));
    for (let attempt = 0; attempt < 5; attempt++)
      await expect(unavailable.fetchCapabilities()).rejects.toMatchObject({ detail: { statusCode: 503 } });
    const healthy = await services.clientFor(row("healthy"));
    await expect(healthy.fetchCapabilities()).rejects.toThrow(/circuit/i);
    expect(requests.filter((request) => request === "/unavailable/api:caps")).toHaveLength(5);
    expect(requests).not.toContain("/healthy/api:caps");
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await ctx.cleanup();
  }
});
