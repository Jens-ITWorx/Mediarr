import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SecretBox } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import { beginMigrationConfigRestorePoint } from "./services/configRestorePoints.js";
import { syncSourceLinks, type SourceSyncDeps } from "./services/sourceLinks.js";

/**
 * Audit 2026-12-24: the kept Prowlarr link re-"merged" every indexer key on every 6-hour run, with a
 * full recovery snapshot and one configuration restore point per indexer each time. A repeated run
 * that finds nothing new must change nothing and take no snapshot.
 */
const location = "http://prowlarr:9696";
const key = ["prowlarr", "example", "value"].join("-");
const cipher = new SecretBox("test-master-key-with-at-least-32-characters!");
let ctx: TestDbContext;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const response = (body: unknown, url: string): SafeResponse => ({
  statusCode: 200,
  headers: {},
  body: Buffer.from(JSON.stringify(body)),
  url,
  text: () => JSON.stringify(body),
  json: () => body,
});
const prowlarr: HttpRequester = {
  request: async (raw) => {
    const url = String(raw);
    const route = new URL(url).pathname;
    if (route === "/api/v1/system/status") return response({ version: "2.1.3" }, url);
    if (route === "/api/v1/indexer")
      return response([{ id: 1, name: "1337x", enable: true, protocol: "torrent", priority: 25 }], url);
    return response([], url);
  },
};

async function seed() {
  const at = new Date().toISOString();
  // A Sonarr import left Prowlarr's endpoint under Sonarr's name, without a usable key.
  await ctx.handle.db.insertInto("indexers").values({
    id: "ix-1", name: "1337x (Prowlarr)", protocol: "torznab", enabled: 1, priority: 25,
    url: `${location}/1/api`, api_key: null, categories: "[]", definition_id: null, settings: "{}",
    request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null,
    minimum_seeders: null, seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null,
    proxy: null, created_at: at, updated_at: at,
  }).execute();
  await ctx.handle.db.insertInto("source_links").values({
    id: "link-1", app: "prowlarr", location, api_key: cipher.encrypt(key), path_mappings: "[]", enabled: 1,
    created_at: at, updated_at: at, last_run_at: null, last_status: null, last_detail: null,
  }).execute();
}

function deps(backupDatabase: () => Promise<string>): SourceSyncDeps {
  return {
    db: ctx.handle.db,
    cipher,
    http: prowlarr,
    authorizeEffect: async () => undefined,
    backupDatabase,
    applyOptions: {
      beforeConfigurationMutation: (trx, items) => beginMigrationConfigRestorePoint(trx, items, cipher),
    },
    reloadNaming: async () => undefined,
    appendApplied: async () => undefined,
    enqueueFileReconcile: async () => "job",
    enqueueLibraryScan: async () => [],
    compareProwlarr: async () => "report",
    reportFailure: async () => undefined,
    isEffectDenied: () => false,
  };
}

const restorePoints = async () =>
  (await ctx.handle.db.selectFrom("config_docs").select("id").where("source", "=", "automatic").execute()).length;
const latestApply = async () =>
  JSON.parse(
    (await ctx.handle.db.selectFrom("migration_reports").select("result").where("mode", "=", "apply")
      .orderBy("created_at", "desc").limit(1).executeTakeFirstOrThrow()).result!
  ) as { merged: number; created: number };

describe("a repeated kept-Prowlarr sync", () => {
  it("merges the key once, then changes nothing and takes no recovery snapshot", async () => {
    await seed();
    const backup = vi.fn(async () => "/config/backups/backup-x.db");

    const first = await syncSourceLinks(deps(backup), { runId: "run-1" });
    expect(first.links[0]).toMatchObject({ status: "ok" });
    expect(backup).toHaveBeenCalledTimes(1);
    expect((await latestApply()).merged).toBe(1);
    const stored = await ctx.handle.db.selectFrom("indexers").select(["api_key", "updated_at"])
      .where("id", "=", "ix-1").executeTakeFirstOrThrow();
    expect(cipher.decrypt(stored.api_key!)).toBe(key);
    const pointsAfterFirst = await restorePoints();

    const second = await syncSourceLinks(deps(backup), { runId: "run-2" });
    expect(second.links[0]).toMatchObject({ status: "ok" });
    expect((await latestApply()).merged).toBe(0);
    expect(backup).toHaveBeenCalledTimes(1);
    expect(await restorePoints()).toBe(pointsAfterFirst);
    const after = await ctx.handle.db.selectFrom("indexers").select(["api_key", "updated_at"])
      .where("id", "=", "ix-1").executeTakeFirstOrThrow();
    expect(after).toEqual(stored);
  });

  it("still sets a key that differs from Prowlarr's", async () => {
    await seed();
    await ctx.handle.db.updateTable("indexers").set({ api_key: cipher.encrypt("an-older-key") })
      .where("id", "=", "ix-1").execute();
    const backup = vi.fn(async () => "/config/backups/backup-x.db");
    await syncSourceLinks(deps(backup), { runId: "run-1" });
    expect(backup).toHaveBeenCalledTimes(1);
    expect((await latestApply()).merged).toBe(1);
    const stored = await ctx.handle.db.selectFrom("indexers").select("api_key").where("id", "=", "ix-1").executeTakeFirstOrThrow();
    expect(cipher.decrypt(stored.api_key!)).toBe(key);
  });
});
