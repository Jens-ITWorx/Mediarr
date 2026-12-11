import { beforeEach, afterEach, describe, it, expect } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ListSyncEngine, type RemoteListItem } from "./lists.js";

let context: TestDbContext;
beforeEach(async () => {
  context = await createSqliteTestDb();
});
afterEach(async () => {
  await context.cleanup();
});

describe("list snapshot concurrency and source changes", () => {
  it("serializes overlapping first syncs without duplicate keys or partial snapshots", async () => {
    const engine = new ListSyncEngine(context.handle.db);
    let arrivals = 0;
    let release!: () => void;
    const bothFetched = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.register({
      kind: "fixture",
      fetchItems: async () => {
        if (++arrivals === 2) release();
        await bothFetched;
        return [
          { externalKey: "one", title: "Concurrent one", year: 2024 },
          { externalKey: "two", title: "Concurrent two", year: 2025 },
        ];
      },
    });
    const id = await engine.createSource({ name: "Concurrent", kind: "fixture", domain: "movie" });
    const results = await Promise.all([engine.sync(id), engine.sync(id)]);
    expect(results.map((result) => result.added.length).sort()).toEqual([0, 2]);
    expect(
      await context.handle.db
        .selectFrom("list_items")
        .selectAll()
        .where("source_id", "=", id)
        .execute()
    ).toHaveLength(2);
  });

  it("rejects an in-flight response if the configured source URL changed", async () => {
    const engine = new ListSyncEngine(context.handle.db);
    engine.register({
      kind: "fixture",
      fetchItems: async (source) => {
        await context.handle.db
          .updateTable("list_sources")
          .set({ url: "https://example.com/changed" })
          .where("id", "=", source.id)
          .execute();
        return [{ externalKey: "wrong-source", title: "Outdated response", year: 2024 }];
      },
    });
    const id = await engine.createSource({
      name: "Changed",
      kind: "fixture",
      domain: "movie",
      url: "https://example.com/original",
    });
    await expect(engine.sync(id)).rejects.toThrow("configuration changed");
    expect(await context.handle.db.selectFrom("list_items").selectAll().execute()).toEqual([]);
  });

  it("rejects conflicting remote keys without partly replacing the previous snapshot", async () => {
    const engine = new ListSyncEngine(context.handle.db);
    let items: RemoteListItem[] = [{ externalKey: "old", title: "Existing snapshot", year: 2024 }];
    engine.register({ kind: "fixture", fetchItems: async () => items });
    const id = await engine.createSource({ name: "Atomic", kind: "fixture", domain: "movie" });
    await engine.sync(id);
    const before = await context.handle.db.selectFrom("list_items").selectAll().execute();
    items = [
      { externalKey: "new", title: "One", year: 2024 },
      { externalKey: "new", title: "Different", year: 2024 },
    ];
    await expect(engine.sync(id)).rejects.toThrow("conflicting");
    expect(await context.handle.db.selectFrom("list_items").selectAll().execute()).toEqual(before);
  });

  it("never commits an externally fetched snapshot after cancellation", async () => {
    const engine = new ListSyncEngine(context.handle.db);
    const controller = new AbortController();
    engine.register({
      kind: "fixture",
      fetchItems: async () => {
        controller.abort(new Error("cancelled fixture refresh"));
        return [{ externalKey: "cancelled", title: "Cancelled response", year: 2024 }];
      },
    });
    const id = await engine.createSource({ name: "Cancelled", kind: "fixture", domain: "movie" });
    await expect(engine.sync(id, { signal: controller.signal })).rejects.toThrow(
      "cancelled fixture refresh"
    );
    expect(await context.handle.db.selectFrom("list_items").selectAll().execute()).toEqual([]);
  });
});
