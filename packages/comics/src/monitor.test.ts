import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { ComicSeriesMonitorProvider, ComicVineIssueSource, type ComicIssueSource } from "./monitor.js";

/**
 * Comic monitoring reuses the MonitorProvider contract (M26) — no comics-specific scheduler. The
 * provider is provider-agnostic (any ComicIssueSource drives it); ComicVine is one source.
 */
describe("ComicSeriesMonitorProvider", () => {
  const fakeSource = (issues: { externalId: string; issueIdentifier: string; storeDate?: string | null }[]): ComicIssueSource => ({
    listIssues: () => Promise.resolve(issues),
  });

  it("discovers upcoming issues and advances the cursor (future direction)", async () => {
    const provider = new ComicSeriesMonitorProvider(
      fakeSource([
        { externalId: "4000-1", issueIdentifier: "1", storeDate: "2024-01-03" },
        { externalId: "4000-2", issueIdentifier: "2", storeDate: "2024-02-07" },
        { externalId: "4000-3", issueIdentifier: "3", storeDate: "2024-03-06" },
      ])
    );
    const first = await provider.discover({ locator: "4050-1", cursor: null, direction: "future", limit: 10 });
    expect(first.items.map((i) => i.metadata?.issueIdentifier)).toEqual(["1", "2", "3"]);
    expect(first.cursor.lastPublishedAt).toBe("2024-03-06");

    // next poll from the cursor returns only newer items (none yet)
    const second = await provider.discover({ locator: "4050-1", cursor: first.cursor, direction: "future", limit: 10 });
    expect(second.items).toHaveLength(0);
  });

  it.each([null, { lastExternalId: null, lastPublishedAt: null }])("walks backfill pages to exhaustion without repeating an issue from %j", async (cursor) => {
    const provider = new ComicSeriesMonitorProvider(fakeSource([
      { externalId: "4000-1", issueIdentifier: "1" },
      { externalId: "4000-2", issueIdentifier: "2" },
      { externalId: "4000-3", issueIdentifier: "3" },
    ]));
    const first = await provider.discover({ locator: "4050-1", cursor, direction: "backfill", limit: 2 });
    expect(first.items.map((item) => item.externalId)).toEqual(["4000-3", "4000-2"]);
    expect(first.cursor).toEqual({ lastExternalId: "4000-2", lastPublishedAt: null });
    const second = await provider.discover({ locator: "4050-1", cursor: first.cursor, direction: "backfill", limit: 2 });
    expect(second.items.map((item) => item.externalId)).toEqual(["4000-1"]);
    const exhausted = await provider.discover({ locator: "4050-1", cursor: second.cursor, direction: "backfill", limit: 2 });
    expect(exhausted.items).toEqual([]);
    expect(exhausted.cursor).toEqual(second.cursor);
  });

  it("resumes a raw ComicVine cursor across a numeric ID digit boundary", async () => {
    const provider = new ComicSeriesMonitorProvider(fakeSource([
      { externalId: "4000-1000001", issueIdentifier: "3" },
      { externalId: "4000-999999", issueIdentifier: "1" },
      { externalId: "4000-1000000", issueIdentifier: "2" },
    ]));
    const next = await provider.discover({
      locator: "4050-1", cursor: { lastExternalId: "4000-999999", lastPublishedAt: null }, direction: "future", limit: 1,
    });
    expect(next.items.map((item) => item.externalId)).toEqual(["4000-1000000"]);
    expect(next.cursor.lastExternalId).toBe("4000-1000000");
    const last = await provider.discover({ locator: "4050-1", cursor: next.cursor, direction: "future", limit: 1 });
    expect(last.items.map((item) => item.externalId)).toEqual(["4000-1000001"]);
    const history = await provider.discover({ locator: "4050-1", cursor: last.cursor, direction: "backfill", limit: 2 });
    expect(history.items.map((item) => item.externalId)).toEqual(["4000-1000000", "4000-999999"]);
  });

  it("uses a stable total order when a source mixes numeric and opaque IDs", async () => {
    const ids = ["4000-9", "4000-1a", "4000-10"];
    for (const order of [ids, [...ids].reverse()]) {
      const provider = new ComicSeriesMonitorProvider(fakeSource(order.map((externalId) => ({ externalId, issueIdentifier: externalId }))));
      const first = await provider.discover({ locator: "mixed", cursor: null, direction: "future", limit: 2 });
      const second = await provider.discover({ locator: "mixed", cursor: first.cursor, direction: "future", limit: 2 });
      expect([...first.items, ...second.items].map((item) => item.externalId)).toEqual(["4000-9", "4000-10", "4000-1a"]);
    }
  });

  it("checkpoints missing dates exactly while retaining date-first ordering", async () => {
    const provider = new ComicSeriesMonitorProvider(fakeSource([
      { externalId: "4000-1000001", issueIdentifier: "1" },
      { externalId: "4000-999999", issueIdentifier: "2", storeDate: "2026-11-01" },
    ]));
    const history = await provider.discover({
      locator: "4050-1", cursor: { lastExternalId: "4000-999999", lastPublishedAt: "2026-11-01" }, direction: "backfill", limit: 1,
    });
    expect(history.items.map((item) => item.externalId)).toEqual(["4000-1000001"]);
    expect(history.cursor).toEqual({ lastExternalId: "4000-1000001", lastPublishedAt: null });
    const exhausted = await provider.discover({ locator: "4050-1", cursor: history.cursor, direction: "backfill", limit: 1 });
    expect(exhausted.items).toEqual([]);
  });

  it("returns only items newer than the cursor after new issues arrive", async () => {
    const provider = new ComicSeriesMonitorProvider(
      fakeSource([
        { externalId: "4000-1", issueIdentifier: "1", storeDate: "2024-01-03" },
        { externalId: "4000-4", issueIdentifier: "4", storeDate: "2024-04-03" },
      ])
    );
    const result = await provider.discover({
      locator: "4050-1",
      cursor: { lastPublishedAt: "2024-01-03", lastExternalId: "4000-1" },
      direction: "future",
      limit: 10,
    });
    expect(result.items.map((i) => i.metadata?.issueIdentifier)).toEqual(["4"]);
  });
});

describe("ComicVineIssueSource (evidence only)", () => {
  let server: Server;
  let base: string;
  let mode: "ok" | "rate107" = "ok";
  beforeEach(async () => {
    mode = "ok";
    server = createServer((_req, res) => {
      if (mode === "rate107") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ error: "rate limit", status_code: 107 }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ error: "OK", results: { issues: [{ id: 6789, issue_number: "1", name: "First" }, { id: 6790, issue_number: "1.5" }] } })
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => server.close());

  it("maps a volume's issues to descriptors", async () => {
    const src = new ComicVineIssueSource(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), async () => "k", base);
    const issues = await src.listIssues("4050-18166");
    expect(issues).toEqual([
      { externalId: "4000-6789", issueIdentifier: "1", title: "First", storeDate: null },
      { externalId: "4000-6790", issueIdentifier: "1.5", title: null, storeDate: null },
    ]);
  });

  it("distinguishes a ComicVine PAYLOAD status 107 from an HTTP status (does not treat 107 as HTTP)", async () => {
    mode = "rate107";
    const src = new ComicVineIssueSource(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), async () => "k", base);
    await expect(src.listIssues("4050-18166")).rejects.toThrow(/payload status 107/);
  });

  it("degrades cleanly when unconfigured (no credential)", async () => {
    const src = new ComicVineIssueSource(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), async () => null, base);
    await expect(src.listIssues("4050-18166")).rejects.toThrow(/not configured/);
  });
});
