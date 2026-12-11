import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { nowIso } from "@mediarr/database";
import { MigrationExecution } from "./services/migrationExecution.js";
import { createRuntime } from "./services/runtime.js";
import { MutationGuard, RuntimeModeService } from "./services/operations.js";
import { EffectBroker } from "@mediarr/effects";
import { AdapterRegistry, ClientRouter, DownloadPoller, capabilityTable, type ClientJob } from "@mediarr/download-clients";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as scopeValidation from "./services/migrationScope.js";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  MovieRepresentationRepository,
} from "@mediarr/domain";
import {
  captureMigrationScope,
} from "./services/migrationScope.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});
async function fixture(domain: "movie" | "series" = "movie") {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-scope-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });
  const rootPath = path.join(tmp, "library");
  const otherPath = path.join(tmp, "other");
  mkdirSync(rootPath);
  mkdirSync(otherPath);
  const db = ctx.handle.db;
  const roots = new RootFolderRepository(db);
  const rootId = await roots.create({ domain, path: rootPath, label: "Allowed" });
  const otherId = await roots.create({ domain, path: otherPath, label: "Other" });
  const profiles = new RepresentationProfileRepository(db);
  const slot = {
    key: "hd",
    label: "HD",
    rootFolderId: rootId,
    qualityProfileId: null,
    clientTag: "video-hd",
    required: true,
  };
  const profileId = await profiles.create({
    domain,
    name: "Scoped",
    isDefault: true,
    slots: [slot],
  });
  let itemId: string;
  let resourceRef: string;
  if (domain === "movie") {
    itemId = await new MovieRepository(db).create({ title: "Fixture" });
    resourceRef = `movie:${itemId}`;
  } else {
    const series = new SeriesRepository(db);
    itemId = await series.create({ title: "Fixture" });
    await series.addSeason(itemId, 1);
    resourceRef = `episode:${await series.addEpisode(itemId, { seasonNumber: 1, episodeNumber: 1 })}`;
  }
  const scope = await captureMigrationScope(db, { version: 2, domain, rootFolderIds: [rootId], selections: [{ resourceRef, slotKey: "hd" }] });
  await db.insertInto("app_settings").values({ key: "migration.takeover.state", value: JSON.stringify({ mode: "partial", version: 1, scope }), updated_at: nowIso() }).execute();
  await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({
      value: (eb) => eb.ref("excluded.value"),
      updated_at: (eb) => eb.ref("excluded.updated_at"),
    }))
    .execute();
  const execution = new MigrationExecution(db);
  const guard = new MutationGuard(new RuntimeModeService(db), async () => true, (op, risk) => execution.allows(op, risk));
  const broker = new EffectBroker(guard);
  return {
    execution, broker,
    db,
    tmp,
    rootPath,
    otherPath,
    rootId,
    otherId,
    profiles,
    profileId,
    slot,
    itemId,
    resourceRef,
    scope,
  };
}



describe("trusted Partial execution context", () => {
  it.each(["movie", "series"] as const)("mints real broker capabilities only inside scoped %s work", async (domain) => {
    const f = await fixture(domain);
    expect((await f.broker.authorize("ACQUISITION", "download.add")).granted).toBe(false);
    await f.execution.runResource(f.resourceRef, "hd", async () => {
      expect((await f.broker.authorize("ACQUISITION", "download.add")).granted).toBe(true);
      expect(await f.execution.allowsDispatch("movie:forged", "hd")).toBe(false);
      expect(await f.execution.allowsDispatch(f.resourceRef, "wrong-slot")).toBe(false);
      expect((await f.broker.authorize("CONFIG_MUTATION", "settings.edit")).granted).toBe(false);
      expect((await f.broker.authorize("FILESYSTEM_DESTRUCTIVE", "import.upgrade-replace")).granted).toBe(false);
      expect((await f.broker.authorize("ACQUISITION", "creator.download")).granted).toBe(false);
      await expect(f.execution.runJob("hunt.tick", {}, async () => true)).rejects.toThrow(/Partial/);
      const renditionConsumer = vi.fn(async () => true);
      await expect(f.execution.runJob("music.rendition.acquire", {
        version: 1, actorUserId: randomUUID(), expectedBindingRevision: "a".repeat(64),
        target: { albumIdentityId: randomUUID(), editionId: randomUUID(), representationId: randomUUID() },
      }, renditionConsumer)).rejects.toThrow(/Partial/);
      expect(renditionConsumer).not.toHaveBeenCalled();
    });
    expect((await f.broker.authorize("ACQUISITION", "download.add")).granted).toBe(false);
    await expect(f.execution.runResource("creator:other", "hd", async () => true)).rejects.toThrow();
    await expect(f.execution.runResource(`${domain === "movie" ? "episode" : "movie"}:other`, "hd", async () => true)).rejects.toThrow();
    await expect(f.execution.runJob("acquire.search", { resourceRef: f.resourceRef, representationSlot: {} }, async () => true)).rejects.toThrow();
    await f.profiles.update(f.profileId, { slots: [{ ...f.slot, rootFolderId: f.otherId }] });
    await expect(f.execution.runResource(f.resourceRef, "hd", async () => true)).rejects.toThrow();
  });

  it("rechecks profile and takeover mode changes before capability minting", async () => {
    const f = await fixture();
    await f.execution.runResource(f.resourceRef, "hd", async () => {
      await f.profiles.update(f.profileId, { slots: [{ ...f.slot, rootFolderId: f.otherId }] });
      expect((await f.broker.authorize("ACQUISITION", "download.add")).granted).toBe(false);
      await f.profiles.update(f.profileId, { slots: [f.slot] });
      await f.db.updateTable("app_settings").set({ value: JSON.stringify({ mode: "shadow", version: 2 }) }).where("key", "=", "migration.takeover.state").execute();
      expect((await f.broker.authorize("ACQUISITION", "download.add")).granted).toBe(false);
    });
  });

  it("resolves queued import only from its persisted grab and checks every actual destination", async () => {
    const f = await fixture(); const grabId = randomUUID(); const now = nowIso();
    await f.db.insertInto("grabs").values({ id: grabId, release_title: "Fixture", resource_ref: f.resourceRef, indexer_id: null, download_client_id: null, external_client_job_id: null, status: "completed", grabbed_at: now, completed_at: now, import_plan_id: null, correlation_id: grabId, stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: "hd", idempotency_key: grabId }).execute();
    await f.execution.runJob("import.grab", { grabId, resourceRef: "creator:forged", root: f.otherPath }, async () => {
      expect((await f.broker.authorize("FILESYSTEM_WRITE", "import.execute")).granted).toBe(true);
      expect(await f.execution.verifyTarget(path.join(f.rootPath, "Fixture", "film.mkv"))).toBe(true);
      expect(await f.execution.verifyTarget(path.join(f.otherPath, "film.mkv"))).toBe(false);
      await f.db.updateTable("app_settings").set({ value: JSON.stringify({ mode: "observe", version: 2 }) }).where("key", "=", "migration.takeover.state").execute();
      expect(await f.execution.verifyTarget(path.join(f.rootPath, "Fixture", "film.mkv"))).toBe(false);
    });
    await f.db.updateTable("app_settings").set({ value: JSON.stringify({ mode: "partial", version: 3, scope: f.scope }) }).where("key", "=", "migration.takeover.state").execute();
    await f.profiles.update(f.profileId, { slots: [{ ...f.slot, rootFolderId: f.otherId }] });
    await expect(f.execution.runJob("import.grab", { grabId }, async () => true)).rejects.toThrow();
  });

  it("permits mapped same-scope publication and rejects mixed or unmapped paths and disabled policy", async () => {
    const f = await fixture(); const file = path.join(f.rootPath, "film.mkv"); writeFileSync(file, "fixture");
    const movie = await new MovieRepository(f.db).get(f.itemId);
    const rep = await new MovieRepresentationRepository(f.db).ensureSlot({ editionId: movie!.editions[0]!.id, slotKey: "hd", rootFolderId: f.rootId });
    const id = randomUUID(); const now = nowIso();
    await f.db.insertInto("file_assets").values({ id, path: file, size_bytes: 7, mtime: null, media_info: null, discovered_at: now, verified_at: now, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
    await new MovieRepresentationRepository(f.db).attachFile(rep, id);
    const publish = (paths: string[]) => f.execution.runOutbox("mediaserver.refresh", { paths }, () => f.broker.authorize("EXTERNAL_MUTATION", "outbox:mediaserver.refresh"));
    expect((await publish([file])).granted).toBe(true);
    const second = path.join(f.rootPath, "second.mkv"); writeFileSync(second, "fixture");
    const secondId = randomUUID();
    const firstAsset = await f.db.selectFrom("file_assets").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    await f.db.insertInto("file_assets").values({ ...firstAsset, id: secondId, path: second }).execute();
    await new MovieRepresentationRepository(f.db).attachFile(rep, secondId);
    await f.execution.runOutbox("mediaserver.refresh", { paths: [file, second] }, async () => {
      await f.db.updateTable("file_assets").set({ missing_since: now }).where("id", "=", id).execute();
      expect((await f.broker.authorize("EXTERNAL_MUTATION", "outbox:mediaserver.refresh")).granted).toBe(false);
    });
    await f.db.updateTable("file_assets").set({ missing_since: null }).where("id", "=", id).execute();
    await expect(publish([file, path.join(f.otherPath, "not-mapped.mkv")])).rejects.toThrow();
    await f.profiles.update(f.profileId, { slots: [{ ...f.slot, lifecycle: { subtitlesEnabled: true, subtitleProfileId: null, publishToMediaServer: false, publishToTdarr: true, retention: { mode: "keep", minimumAgeDays: 30 } } }] });
    await expect(publish([file])).rejects.toThrow();
  });
});

it("scoped polling transitions only allowed grabs and rechecks after external observation", async () => {
  const f = await fixture(); const now = nowIso(); const clientId = randomUUID();
  await f.db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "fixture", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: now, updated_at: now }).execute();
  const allowed = randomUUID(); const denied = randomUUID();
  for (const id of [allowed, denied]) await f.db.insertInto("grabs").values({ id, release_title: "Fixture", resource_ref: id === allowed ? f.resourceRef : "creator:outside", indexer_id: null, download_client_id: clientId, external_client_job_id: id, status: "sent", grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: id, stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: "hd", idempotency_key: id }).execute();
  let changeModeDuringRead = false;
  const registry = new AdapterRegistry();
  registry.register({ kind: "fixture", capabilities: capabilityTable("torrent", { reportsOutputPath: true }), testConnection: async () => ({ ok: true }), add: async () => { throw new Error("No add in polling"); }, getJobs: async () => {
    if (changeModeDuringRead) await f.db.updateTable("app_settings").set({ value: JSON.stringify({ mode: "shadow", version: 2 }) }).where("key", "=", "migration.takeover.state").execute();
    return [allowed, denied].map((id): ClientJob => ({ externalId: id, name: "Fixture", state: "completed", progress: 1, sizeBytes: 10, uploadedBytes: 0, ratio: 0, seedingTimeSeconds: 0, etaSeconds: null, category: null, savePath: f.tmp, contentPath: path.join(f.tmp, "download.mkv"), seeding: true, errorMessage: null }));
  } });
  const poller = new DownloadPoller(f.db, new ClientRouter(f.db, registry), { authorizeGrab: (id) => f.execution.allowsGrab(id) });
  await f.execution.runJob("downloads.poll", null, async () => {
    expect((await f.broker.authorize("DB_MUTATE", "job:downloads.poll")).granted).toBe(true);
    expect((await f.broker.authorize("ACQUISITION", "download.add")).granted).toBe(false);
    expect((await poller.pollOnce()).map((outcome) => outcome.grabId)).toEqual([allowed]);
  });
  expect((await f.db.selectFrom("grabs").select("status").where("id", "=", denied).executeTakeFirstOrThrow()).status).toBe("sent");
  await f.db.updateTable("grabs").set({ status: "sent" }).where("id", "=", allowed).execute();
  changeModeDuringRead = true;
  expect(await poller.pollOnce()).toEqual([]);
  expect((await f.db.selectFrom("grabs").select("status").where("id", "=", allowed).executeTakeFirstOrThrow()).status).toBe("sent");
});

it("runs scoped completion polling through the actual runtime import journal while deny-all stays enabled", async () => {
  const f = await fixture(); const now = nowIso(); const clientId = randomUUID(); const grabId = randomUUID();
  const downloads = path.join(f.tmp, "downloads"); mkdirSync(downloads);
  const source = path.join(downloads, "Fixture.1080p.WEB-DL.mkv"); writeFileSync(source, "disposable media fixture");
  await f.db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "fixture", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: JSON.stringify({ pathMappings: [{ remotePrefix: downloads, localPrefix: downloads }] }), created_at: now, updated_at: now }).execute();
  await f.db.insertInto("grabs").values({ id: grabId, release_title: "Fixture.1080p.WEB-DL", resource_ref: f.resourceRef, indexer_id: null, download_client_id: clientId, external_client_job_id: grabId, status: "sent", grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: grabId, stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: "hd", representation_slot_key: "hd", idempotency_key: grabId }).execute();
  const runtime = createRuntime(f.db, { dataDir: f.tmp, pollMs: 20, libraryRoots: { movie: f.rootPath, series: f.otherPath }, testDownloadAdapter: {
    kind: "fixture", capabilities: capabilityTable("torrent", { reportsOutputPath: true }), testConnection: async () => ({ ok: true }), add: async () => { throw new Error("No add in completion fixture"); },
    getJobs: async () => [{ externalId: grabId, name: "Fixture", state: "completed", progress: 1, sizeBytes: 24, uploadedBytes: 0, ratio: 0, seedingTimeSeconds: 0, etaSeconds: null, category: null, savePath: downloads, contentPath: source, seeding: true, errorMessage: null }],
  } });
  cleanups.push(async () => runtime.stop());
  await runtime.engine.enqueue("downloads.poll", null);
  await runtime.engine.start();
  await expect.poll(async () => (await f.db.selectFrom("grabs").select("status").where("id", "=", grabId).executeTakeFirstOrThrow()).status, { timeout: 10000, interval: 50 }).toBe("imported");
  const operations = await f.db.selectFrom("file_operations").selectAll().execute();
  expect(operations.length).toBeGreaterThan(0);
  expect(operations.every((op) => op.state === "done" && op.target_path?.replace(/\\/g, "/").startsWith(f.rootPath.replace(/\\/g, "/")))).toBe(true);
  expect((await f.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirstOrThrow()).value).toBe("1");
});

it("revokes the target guard when rollback happens during path validation", async () => {
  const f = await fixture(); const now = nowIso(); const grabId = randomUUID();
  await f.db.insertInto("grabs").values({ id: grabId, release_title: "Fixture", resource_ref: f.resourceRef, indexer_id: null, download_client_id: null, external_client_job_id: null, status: "completed", grabbed_at: now, completed_at: now, import_plan_id: null, correlation_id: grabId, stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: "hd", idempotency_key: grabId }).execute();
  const validate = scopeValidation.validateMigrationScopeDestinations;
  vi.spyOn(scopeValidation, "validateMigrationScopeDestinations").mockImplementation(async (...args) => {
    const result = await validate(...args);
    await f.db.updateTable("app_settings").set({ value: JSON.stringify({ mode: "observe", version: 2 }) }).where("key", "=", "migration.takeover.state").execute();
    return result;
  });
  await f.execution.runJob("import.grab", { grabId }, async () => {
    expect((await f.broker.authorize("FILESYSTEM_WRITE", "import.execute")).granted).toBe(true);
    expect(await f.execution.verifyTarget(path.join(f.rootPath, "film.mkv"))).toBe(false);
  });
});

it("rejects a scoped episode download that maps another unmonitored episode before journal creation", async () => {
  const f = await fixture("series"); const now = nowIso(); const clientId = randomUUID(); const grabId = randomUUID();
  const otherEpisode = await new SeriesRepository(f.db).addEpisode(f.itemId, { seasonNumber: 1, episodeNumber: 2 });
  await f.db.updateTable("episodes").set({ monitored: 0 }).where("identity_id", "=", otherEpisode).execute();
  const downloads = path.join(f.tmp, "downloads"); mkdirSync(downloads);
  const source = path.join(downloads, "Fixture.S01E02.1080p.WEB-DL.mkv"); writeFileSync(source, "disposable media fixture");
  await f.db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "fixture", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: JSON.stringify({ pathMappings: [{ remotePrefix: downloads, localPrefix: downloads }] }), created_at: now, updated_at: now }).execute();
  await f.db.insertInto("grabs").values({ id: grabId, release_title: "Fixture.S01E01.1080p.WEB-DL", resource_ref: f.resourceRef, indexer_id: null, download_client_id: clientId, external_client_job_id: grabId, status: "completed", grabbed_at: now, completed_at: now, import_plan_id: null, correlation_id: grabId, stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: source, representation_slot: "hd", representation_slot_key: "hd", idempotency_key: grabId }).execute();
  const runtime = createRuntime(f.db, { dataDir: f.tmp, libraryRoots: { movie: f.otherPath, series: f.rootPath } });
  cleanups.push(async () => runtime.stop());
  const result = await runtime.migrationExecution.runJob("import.grab", { grabId }, () => runtime.orchestrator.importCompleted(grabId, { allowDestructive: false }));
  expect(result.status).not.toBe("imported");
  expect(result.reason).toContain("outside the reviewed import scope");
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
  expect(await f.db.selectFrom("episode_file_mappings").select("file_asset_id").execute()).toHaveLength(0);
  expect((await f.db.selectFrom("episodes").select("monitored").where("identity_id", "=", otherEpisode).executeTakeFirstOrThrow()).monitored).toBe(0);
});
