import { describe, expect, it } from "vitest";
import type { ListSourcesTable } from "@mediarr/database";
import type { HttpRequester, SafeRequestOptions } from "@mediarr/networking";
import { LetterboxdWatchlistAdapter, letterboxdWatchlistProfile } from "./public-list-adapters.js";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { ListSyncEngine } from "./lists.js";

const source = { domain: "movie", url: "https://letterboxd.com/member_one/watchlist/" } as ListSourcesTable;
function fixture(pages: unknown[], failPage?: number) {
  const calls: { url: string; options: SafeRequestOptions }[] = [];
  let page = 0;
  const http: HttpRequester = { request: async (raw, options = {}) => {
    const url = String(raw);
    calls.push({ url, options });
    const index = page;
    const body = options.method === "HEAD" ? {} : options.method === "POST"
      ? { access_token: "public-token", token_type: "Bearer", expires_in: 3600 }
      : pages[page++];
    const text = JSON.stringify(body);
    return { url, statusCode: options.method === "GET" && index === failPage ? 403 : 200,
      headers: { "content-type": "application/json", "x-letterboxd-identifier": "memberLID" },
      body: Buffer.from(text ?? ""), text: () => text, json: () => body };
  } };
  return { calls, adapter: new LetterboxdWatchlistAdapter(http,
    async () => ({ clientId: "app+id", clientSecret: "app&secret" })) };
}

describe("ST065 official public Letterboxd watchlist", () => {
  it("resolves exact member LID, uses public client credentials and completes every cursor page", async () => {
    const { adapter, calls } = fixture([
      { items: [{ id: "filmA", name: "Film A", releaseYear: 2025 }], next: "cursor+one", itemCount: 2 },
      { items: [{ id: "filmB", name: "Film B" }], itemCount: 2 },
    ]);
    expect(await adapter.fetchItems(source)).toEqual([
      { externalKey: "letterboxd:filmA", title: "Film A", year: 2025 },
      { externalKey: "letterboxd:filmB", title: "Film B" },
    ]);
    expect(calls[0]).toMatchObject({ url: "https://letterboxd.com/member_one/", options: { method: "HEAD" } });
    const form = new URLSearchParams(String(calls[1]!.options.body));
    expect(Object.fromEntries(form)).toEqual({ grant_type: "client_credentials", client_id: "app+id", client_secret: "app&secret" });
    expect(calls.every(({ options }) => options.redirect === "manual")).toBe(true);
    expect(calls[0]!.options.headers).toBeUndefined();
    expect(calls[3]!.url).toContain("cursor=cursor%2Bone");
    expect(calls.slice(2).every(({ url }) => url.startsWith("https://api.letterboxd.com/api/v0/member/memberLID/watchlist?"))).toBe(true);
  });

  it("never returns partial snapshots on private/error, truncation, repeated identity/cursor or overbudget", async () => {
    const first = { items: [{ id: "a", name: "A" }], next: "next", itemCount: 2 };
    await expect(fixture([first, { items: [] }], 1).adapter.fetchItems(source)).rejects.toThrow(/HTTP 403/);
    await expect(fixture([{ items: [], itemCount: 1 }]).adapter.fetchItems(source)).rejects.toThrow(/declared item count/);
    await expect(fixture([first, { items: [{ id: "a", name: "A" }] }]).adapter.fetchItems(source)).rejects.toThrow(/duplicate/);
    await expect(fixture([first, { items: [{ id: "b", name: "B" }], next: "next" }]).adapter.fetchItems(source)).rejects.toThrow(/cyclic/);
    await expect(fixture([{ items: [], itemCount: 5001 }]).adapter.fetchItems(source)).rejects.toThrow(/5,000/);
  });

  it("refuses diary/RSS/filter URLs and missing approved application access before network I/O", async () => {
    for (const url of ["https://letterboxd.com/member/rss/", "https://letterboxd.com/member/watchlist/?page=2",
      "https://letterboxd.com.evil/member/watchlist/", "https://user:pass@letterboxd.com/member/watchlist/"]) {
      expect(() => letterboxdWatchlistProfile(url)).toThrow();
    }
    let called = false;
    const http: HttpRequester = { request: async () => { called = true; throw new Error("unexpected network"); } };
    await expect(new LetterboxdWatchlistAdapter(http, async () => null).fetchItems(source)).rejects.toThrow(/approved API/);
    expect(called).toBe(false);
  });

  it("preserves existing presence and removal state when a later public API page becomes private", async () => {
    const context = await createSqliteTestDb();
    try {
      const db = context.handle.db;
      const engine = new ListSyncEngine(db);
      engine.register(fixture([{ items: [{ id: "old", name: "Already present" }], itemCount: 1 }]).adapter);
      const id = await engine.createSource({ name: "Public watchlist", kind: "letterboxd-watchlist",
        domain: "movie", url: source.url! });
      await engine.sync(id);
      const before = await db.selectFrom("list_items").selectAll().where("source_id", "=", id).execute();
      const subsequentEngine = new ListSyncEngine(db);
      subsequentEngine.register(fixture([
        { items: [{ id: "new", name: "Partial page" }], next: "private-page", itemCount: 2 }, { items: [] },
      ], 1).adapter);
      await expect(subsequentEngine.sync(id)).rejects.toThrow(/HTTP 403/);
      expect(await db.selectFrom("list_items").selectAll().where("source_id", "=", id).execute()).toEqual(before);
    } finally {
      await context.cleanup();
    }
  });
});
