import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import type { DownloadClientAdapter } from "@mediarr/download-clients";
import type { EffectCapability } from "@mediarr/effects";
import { applyImportedCategory, importedCategoryOf } from "./importedCategory.js";

let ctx: TestDbContext;
beforeEach(async () => { ctx = await createSqliteTestDb(); });
afterEach(async () => { await ctx.cleanup(); });

async function seed(settings: string, externalId: string | null = "abc123") {
  const db = ctx.handle.db;
  await db.insertInto("download_clients").values({
    id: "c1", name: "deluge", kind: "deluge", enabled: 1, priority: 1, host: "h", port: 1, use_ssl: 0, url_base: null,
    username: null, password: null, api_key: null, category: "radarr", settings, created_at: nowIso(), updated_at: nowIso(),
  }).execute();
  const columns = await db.introspection.getTables().then((tables) => tables.find((t) => t.name === "grabs")!.columns);
  const row: Record<string, unknown> = {};
  for (const column of columns) {
    if (!column.isNullable && !column.hasDefaultValue)
      row[column.name] = column.dataType.toLowerCase().includes("int") ? 0 : "x";
  }
  Object.assign(row, { id: "g1", download_client_id: "c1", external_client_job_id: externalId });
  await db.insertInto("grabs").values(row as never).execute();
}

function adapter(setCategory: DownloadClientAdapter["setCategory"]): DownloadClientAdapter {
  return { capabilities: { supportsSetCategory: true }, setCategory } as unknown as DownloadClientAdapter;
}
const cap = {} as EffectCapability;

describe("category after import", () => {
  it("reads only a non-empty string setting", () => {
    expect(importedCategoryOf('{"importedCategory":" imported "}')).toBe("imported");
    expect(importedCategoryOf('{"importedCategory":""}')).toBeNull();
    expect(importedCategoryOf("{bad")).toBeNull();
  });

  it("moves the imported torrent to the client's category after import", async () => {
    await seed('{"importedCategory":"imported"}');
    const setCategory = vi.fn(async () => undefined);
    const outcome = await applyImportedCategory({
      db: ctx.handle.db, adapterFor: () => adapter(setCategory), configFor: () => ({}) as never, authorize: async () => cap,
    }, "g1");
    expect(outcome).toEqual({ status: "applied", category: "imported", clientId: "c1" });
    expect(setCategory).toHaveBeenCalledWith(cap, {}, "abc123", "imported");
  });

  it("does nothing without the setting, without permission, and reports a client failure", async () => {
    await seed("{}");
    const setCategory = vi.fn(async () => undefined);
    const deps = { db: ctx.handle.db, adapterFor: () => adapter(setCategory), configFor: () => ({}) as never, authorize: async () => cap };
    expect((await applyImportedCategory(deps, "g1")).status).toBe("skipped");
    await ctx.handle.db.updateTable("download_clients").set({ settings: '{"importedCategory":"imported"}' }).execute();
    expect(await applyImportedCategory({ ...deps, authorize: async () => null }, "g1")).toMatchObject({ status: "skipped" });
    expect(setCategory).not.toHaveBeenCalled();
    const failing = adapter(vi.fn(async () => { throw new Error("label plugin off"); }));
    expect(await applyImportedCategory({ ...deps, adapterFor: () => failing }, "g1"))
      .toEqual({ status: "failed", clientId: "c1", reason: "label plugin off" });
  });
});
