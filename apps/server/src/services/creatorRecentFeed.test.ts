import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";
import * as feedModule from "./creatorRecentFeed.js";
import * as artwork from "../routes/artwork.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { CreatorRepository } from "@mediarr/creator";
import { FileAssetRepository, MetadataRepository } from "@mediarr/domain";
import { readCreatorRecentFeed } from "./creatorRecentFeed.js";

for (const dialect of await testDialects()) describe(`registered creator recent feed [${dialect.name}]`, () => {
  let ctx: TestDbContext;
  let known: string[], unknown: string[], missing: string, present: string, standalone: string;
  const clock = () => "2030-01-01T12:00:00.000Z";
  beforeAll(async () => {
    ctx = await dialect.create();
    const db = ctx.handle.db, repo = new CreatorRepository(db);
    const creators = await Promise.all(["First maker", "Second maker"].map(name => repo.findOrCreateCreator({ providerChannelId: randomUUID(), name })));
    const dates = ["2026-11-07T00:00:00.000Z", "2026-11-07T00:00:00.000Z", "2024-02-29", "2000-02-29T01:02:03.004Z", null, "bad-date", "2025-02-29T00:00:00.000Z", "1900-02-29T00:00:00.000Z"];
    const ids: string[] = [];
    for (const [index, date] of dates.entries()) {
      const { id } = await repo.upsertMedia({ providerMediaId: randomUUID(), creatorIdentityId: creators[index % 2]!, title: `Media ${index}`, url: "https://example.invalid/media", contentKind: "video", publishedAt: date, durationSeconds: index === 0 ? 0 : null });
      ids.push(id);
    }
    known = [ids[0]!, ids[1]!].sort().concat(ids[2]!, ids[3]!); unknown = ids.slice(4).sort();
    present = ids[0]!; missing = ids[1]!;
    const files = new FileAssetRepository(db);
    const good = await files.upsertByPath({ path: `/fixture/${randomUUID()}`, sizeBytes: 42 });
    const lost = await files.upsertByPath({ path: `/fixture/${randomUUID()}`, sizeBytes: 84 });
    await repo.linkMediaFile(present, good.id); await repo.linkMediaFile(missing, lost.id);
    await db.updateTable("file_assets").set({ missing_since: "2026-11-01T00:00:00.000Z" }).where("id", "=", lost.id).execute();
    await new MetadataRepository(db).setField(present, "poster", "https://image.tmdb.org/t/p/w500/fixture.jpg", { provider: "tmdb", sourceId: "fixture" });
    standalone = (await repo.upsertMedia({ providerMediaId: randomUUID(), title: "Standalone media", url: "https://example.invalid/standalone", contentKind: "video" })).id;
  });
  afterAll(async () => { await ctx?.cleanup(); });
  const read = (query: unknown, scope = "a".repeat(64), at = clock) => readCreatorRecentFeed(ctx.handle.db, query, async () => scope, at);
  it("paginates all makers by valid publication and ID, with every unknown calendar date reachable last", async () => {
    const ids: string[] = []; let cursor: string | undefined;
    do {
      const result = await read({ limit: 2, ...(cursor ? { cursor } : {}) });
      expect(result.items.length).toBeLessThanOrEqual(2);
      ids.push(...result.items.map(item => item.id)); cursor = result.nextCursor ?? undefined;
    } while (cursor);
    expect(ids).toEqual([...known, ...unknown]); expect(ids).not.toContain(standalone);
  });
  it("projects current asset presence, zero duration and stored same-origin artwork without paths", async () => {
    const result = await read({ limit: 50 });
    expect(result.items.find(item => item.id === present)).toMatchObject({ status: "on-disk", durationSeconds: 0, artworkUrl: `/api/v1/artwork/poster/${present}` });
    expect(result.items.find(item => item.id === missing)?.status).toBe("recorded-missing");
    expect(result.items.filter(item => unknown.includes(item.id)).every(item => item.publishedAt === null)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("/fixture/");
  });
  it("bounds queries and rejects malformed, cross-scope, resized and expired cursors", async () => {
    await expect(read({ limit: 51 })).rejects.toThrow();
    await expect(read({ cursor: "malformed" })).rejects.toThrow();
    const first = await read({ limit: 2 });
    await expect(read({ limit: 2, cursor: first.nextCursor }, "b".repeat(64))).rejects.toThrow();
    await expect(read({ limit: 3, cursor: first.nextCursor })).rejects.toThrow();
    await expect(read({ limit: 2, cursor: first.nextCursor }, "a".repeat(64), () => "2030-01-01T12:11:00.000Z")).rejects.toThrow();
  });
  it("discards a completed database read when current actor/role/privacy changed during it", async () => {
    let reads = 0;
    await expect(readCreatorRecentFeed(ctx.handle.db, {}, async () => (++reads === 1 ? "a" : "b").repeat(64), clock)).rejects.toThrow();
  });
  it("does not allow records registered after the first-page window into a continuation", async () => {
    const first = await read({ limit: 2 });
    const repo = new CreatorRepository(ctx.handle.db);
    const creator = await repo.findOrCreateCreator({ name: "Late maker", providerChannelId: randomUUID() });
    const { id } = await repo.upsertMedia({ providerMediaId: randomUUID(), creatorIdentityId: creator, title: "Later registered", url: "https://example.invalid/late", contentKind: "video", publishedAt: "2001-01-01T00:00:00.000Z" });
    await ctx.handle.db.updateTable("creator_media").set({ created_at: "2030-01-01T12:01:00.000Z" }).where("identity_id", "=", id).execute();
    const result = await read({ limit: 50 }); expect(result.items.some(item => item.id === id)).toBe(false);
    const next = await read({ limit: 2, cursor: first.nextCursor }); expect(next.items.some(item => item.id === id)).toBe(false);
  });
  it("stops remaining artwork and exposure after an actual held GET response disconnects", async () => {
    const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-creator-recent-"));
    const db = ctx.handle.db, runtime = createRuntime(db, { dataDir: directory });
    const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime, webDistDir: path.join(directory, "no-web") });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const arrived = new Promise<void>(resolve => { entered = resolve; });
    const executor = db.getExecutor(), execute = executor.executeQuery.bind(executor);
    const executeSpy = vi.spyOn(executor, "executeQuery").mockImplementation((async (...args: Parameters<typeof executor.executeQuery>) => {
      const result = await execute(...args);
      if (args[0].sql.includes('from "creator_media" as "media"')) { entered(); await gate; }
      return result;
    }) as typeof executor.executeQuery);
    let observed: AbortSignal | undefined, settled = false, scopes = 0;
    const original = feedModule.readCreatorRecentFeed;
    const feedSpy = vi.spyOn(feedModule, "readCreatorRecentFeed").mockImplementationOnce(async (database, query, currentScope, clock, signal) => {
      observed = signal;
      try { return await original(database, query, async () => { scopes++; return currentScope(); }, clock, signal); }
      finally { settled = true; }
    });
    const artworkSpy = vi.spyOn(artwork, "artworkPresence");
    const controller = new AbortController(); let request: Promise<Response | null> | undefined;
    try {
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
      const cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
      expect((await app.inject({ method: "GET", url: "/api/v1/creators/recent" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/api/v1/creators/recent?limit=51", headers: { cookie } })).statusCode).toBe(400);
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      request = fetch(`${origin}/api/v1/creators/recent`, { headers: { cookie }, signal: controller.signal }).catch(() => null);
      await arrived; controller.abort(); await request;
      await vi.waitFor(() => expect(observed?.aborted).toBe(true));
      release(); await vi.waitFor(() => expect(settled).toBe(true));
      expect(scopes).toBe(1); expect(artworkSpy).not.toHaveBeenCalled();
    } finally {
      controller.abort(); release(); await request;
      executeSpy.mockRestore(); feedSpy.mockRestore(); artworkSpy.mockRestore();
      await app.close(); await runtime.stop();
      const target = realpathSync(directory);
      if (path.dirname(target) !== realpathSync(tmpdir()) || !path.basename(target).startsWith("mediarr-creator-recent-")) throw new Error("Unsafe fixture cleanup");
      rmSync(target, { recursive: true, force: true });
    }
  });
  it("an already-aborted read never checks scope or scans SQL", async () => {
    const controller = new AbortController(); controller.abort(); const scope = vi.fn(async () => "a".repeat(64));
    await expect(readCreatorRecentFeed(ctx.handle.db, {}, scope, clock, controller.signal)).rejects.toBeDefined();
    expect(scope).not.toHaveBeenCalled();
  });

});
