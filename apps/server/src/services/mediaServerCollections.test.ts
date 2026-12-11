import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, IdentityRepository, MediaCollectionRepository } from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { SafeHttpClient, type SafeResponse } from "@mediarr/networking";
import { loadConfig, SecretBox } from "@mediarr/config";
import { sealSettings } from "./secret-fields.js";
import { NativeCollectionNotSentError, type NativeCollectionsPort, type NativeCollectionSnapshot } from "@mediarr/integrations";
import { createMediaServerCollectionService, runMediaServerCollectionPublish, runMediaServerCollectionSweep, type MediaServerCollectionEnqueue } from "./mediaServerCollections.js";
import { mediaCollectionDigest as digest, planMediaServerCollectionMembership, readMediaServerCollectionSource } from "./mediaServerCollectionSelection.js";

let context: TestDbContext | undefined;
afterEach(async () => { vi.restoreAllMocks(); await context?.cleanup(); context = undefined; });
async function fixture() {
  context = await createSqliteTestDb(); const db = context.handle.db, now = nowIso(), actorId = randomUUID(), integrationId = randomUUID();
  await db.insertInto("users").values({ id: actorId, username: "collections-admin", password_hash: "disposable-unit-fixture", role: "admin", disabled_at: null, created_at: now, updated_at: now }).execute();
  await db.insertInto("integrations").values({ id: integrationId, kind: "plex", name: "Configured collections", settings: JSON.stringify({ url: "https://configured.example", token: "disposable-token", userId: "7" }), enabled: 1, last_health: null, last_health_at: null, created_at: now, updated_at: now }).execute();
  const identities: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = await new MovieRepository(db).create({ title: `Canonical movie ${i + 1}`, monitored: true });
    await new IdentityRepository(db).setExternalAlias(id, { provider: "tmdb", namespace: "movie", value: String(11 + i) }); identities.push(id);
  }
  const collections = new MediaCollectionRepository(db), members = (indices: number[]) => indices.map(index => ({ resourceRef: `movie:${identities[index]}`, memberIdentityId: identities[index]!, title: `Canonical movie ${index + 1}` }));
  const sourceId = await collections.create({ domain: "movie", title: "Reviewed local collection", members: members([0, 1]) });
  const nativeContext = { kind: "plex" as const, serverId: "a".repeat(32), accountId: "7", libraryId: "1", domain: "movie" as const };
  let state: NativeCollectionSnapshot | null = null, loseAck = false;
  const catalog = [{ id: "42", tmdbId: "11" }, { id: "43", tmdbId: "12" }, { id: "44", tmdbId: "13" }], commands: string[] = [];
  const native: NativeCollectionsPort = {
    context: async () => nativeContext, catalog: async () => catalog,
    read: async () => { if (!state) throw new Error("No created collection"); return { ...state, itemIds: [...state.itemIds] }; },
    write: async (command, before) => {
      if (command.action !== "create" && state?.revision !== command.expected.revision) throw new NativeCollectionNotSentError();
      await before(); commands.push(command.action);
      const title = command.action === "create" ? command.title : state!.title, itemIds = command.action === "create" ? command.itemIds : command.action === "add" ? [...new Set([...state!.itemIds, ...command.itemIds])] : state!.itemIds.filter(id => !command.itemIds.includes(id));
      expect(itemIds.length).toBeGreaterThan(0); expect(itemIds.length).toBeLessThanOrEqual(100);
      state = { context: nativeContext, id: "900", title, createdAt: "1700000000", itemIds: itemIds.slice().sort(), revision: digest([nativeContext, "900", title, "1700000000", itemIds.slice().sort()]) };
      if (loseAck) throw new Error("Synthetic lost native acknowledgement"); return { id: state.id };
    },
  };
  const options = { native: async () => native, authorize: async () => undefined }, service = createMediaServerCollectionService(db, options), engine = new JobEngine(db, { pollMs: 5, maxConcurrent: 1 });
  const enqueue: MediaServerCollectionEnqueue = async (trx, operationId, ruleId, ownerId) => (await engine.enqueueInTransaction(trx, "media-collections.publish", { operationId }, { actorUserId: ownerId, resourceRef: `media-collection:${ruleId}`, maxAttempts: 1 })).id;
  engine.registerHandler("media-collections.publish", ctx => runMediaServerCollectionPublish(db, ctx, options));
  engine.registerHandler("media-collections.sweep", ctx => runMediaServerCollectionSweep(db, ctx, { ...options, enqueue }));
  const preview = (ruleId?: string, autoEnabled = false) => service.preview(integrationId, { sourceKind: "collection", sourceId, domain: "movie", libraryId: "1", ...(ruleId ? { ruleId } : {}), autoEnabled }, actorId, "fixture-scope", async () => undefined);
  const queue = (token: string) => service.enqueue(integrationId, token, actorId, "fixture-scope", async () => undefined, enqueue, async () => undefined);
  const finish = async (jobId: string, status = "succeeded") => {
    await engine.start(); await vi.waitFor(async () => { const job = await db.selectFrom("jobs").select(["status", "error"]).where("id", "=", jobId).executeTakeFirstOrThrow(); expect(job.status, job.error ?? "").toBe(status); }, { timeout: 5000, interval: 20 }); await engine.stop();
  };
  return { db, actorId, integrationId, sourceId, identities, collections, members, native, nativeContext, catalog, commands, service, engine, preview, queue, finish, loseAck: () => { loseAck = true; }, state: () => state };
}
it("plans disjoint bounded replacements without empty or oversized intermediate native collections", () => {
  for (const kind of ["plex", "jellyfin"] as const) {
    const original = Array.from({ length: 100 }, (_, i) => `old-${i}`), desired = Array.from({ length: 100 }, (_, i) => `new-${i}`), current = new Set(original);
    const plan = planMediaServerCollectionMembership(kind, original, desired);
    for (const step of plan) { step.itemIds.forEach(id => step.action === "add" ? current.add(id) : current.delete(id)); expect(current.size).toBeGreaterThan(0); expect(current.size).toBeLessThanOrEqual(100); }
    expect([...current].sort()).toEqual(desired.slice().sort()); expect(plan.length).toBeLessThanOrEqual(kind === "plex" ? 102 : 4);
  }
});
it("holds missing, ambiguous, unverified and private source bindings instead of guessing native members", async () => {
  const f = await fixture(); f.catalog.push({ id: "99", tmdbId: "11" });
  expect(await f.preview()).toMatchObject({ status: "held", previewToken: null, reasonCodes: ["native-member-ambiguous"], members: [] });
  f.catalog.pop(); f.catalog.splice(1, 1);
  expect((await f.preview()).reasonCodes).toContain("native-member-missing");
  await f.db.updateTable("external_aliases").set({ verified_at: null }).where("identity_id", "=", f.identities[0]!).execute();
  expect((await f.preview()).reasonCodes).toContain("source-provider-identity-unverified");
  await f.db.insertInto("compat_tags").values({ id: 5, label: "Chosen tag", created_at: nowIso() }).execute();
  await f.db.insertInto("resource_tags").values({ tag_id: 5, resource_ref: `adult:${randomUUID()}`, created_at: nowIso() }).execute();
  const tagged = await f.service.preview(f.integrationId, { sourceKind: "tag", sourceId: "5", domain: "movie", libraryId: "1" }, f.actorId, "fixture-scope", async () => undefined);
  expect(tagged).toMatchObject({ status: "held", previewToken: null, members: [] }); expect(tagged.reasonCodes).toContain("source-private-or-unresolved");
  f.catalog.push({ id: "43", tmdbId: "12" });
  await f.db.updateTable("external_aliases").set({ verified_at: nowIso() }).where("identity_id", "=", f.identities[0]!).execute();
  await f.db.insertInto("compat_tags").values({ id: 6, label: "Explicit movie tag", created_at: nowIso() }).execute();
  await f.db.insertInto("resource_tags").values(f.identities.slice(0, 2).map(id => ({ tag_id: 6, resource_ref: `movie:${id}`, created_at: nowIso() }))).execute();
  const validTag = await f.service.preview(f.integrationId, { sourceKind: "tag", sourceId: "6", domain: "movie", libraryId: "1" }, f.actorId, "fixture-scope", async () => undefined);
  expect(validTag).toMatchObject({ status: "ready", memberCount: 2 });
  const sourceInput = { sourceKind: "tag" as const, sourceId: "6", domain: "movie" as const, libraryId: "1" }, beforeConflict = await readMediaServerCollectionSource(f.db, sourceInput), conflictId = randomUUID();
  await f.db.insertInto("identity_conflicts").values({ id: conflictId, provider: "tmdb", namespace: "movie", value: "11", identity_a: f.identities[0]!, identity_b: randomUUID(), status: "open", resolution: null, detected_at: nowIso(), resolved_at: null }).execute();
  const conflicting = await readMediaServerCollectionSource(f.db, sourceInput);
  expect(conflicting.sourceRevision).not.toBe(beforeConflict.sourceRevision); expect(conflicting.reasonCodes).toContain("source-identity-conflict");
  await expect(f.queue(validTag.previewToken!)).rejects.toThrow("review");
  expect((await f.service.preview(f.integrationId, sourceInput, f.actorId, "fixture-scope", async () => undefined)).previewToken).toBeNull();
  await new IdentityRepository(f.db).resolveConflict(conflictId, "Explicit fixture review resolved the canonical binding");
  await f.db.insertInto("resource_tags").values({ tag_id: 6, resource_ref: `movie:${f.identities[2]}`, created_at: nowIso() }).execute();
  await expect(f.queue(validTag.previewToken!)).rejects.toThrow("review");
  expect(await f.db.selectFrom("media_server_collection_operations").selectAll().execute()).toEqual([]);
});
it("uses actual guarded APIs, sealed configuration and the private native runtime factory for reviewed and automatic membership changes", async () => {
  const [{ buildApp }, { createRuntime }] = await Promise.all([import("../app.js"), import("./runtime.js")]);
  const f = await fixture(), directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-native-collection-")), masterKey = "disposable-media-collections-key-at-least-32-characters";
  await f.db.deleteFrom("users").execute();
  await f.db.updateTable("integrations").set({ settings: sealSettings({ url: "https://configured.example", token: "disposable-token", userId: "7" }, new SecretBox(masterKey)) }).where("id", "=", f.integrationId).execute();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory }), runtime = createRuntime(f.db, { dataDir: directory, appConfig: config, masterKey });
  runtime.metadataGovernor.setPolicy("media-collections", { minIntervalMs: 0, foregroundPerMinute: 1000, backgroundPerMinute: 1000 });
  let state: { title: string; itemIds: string[] } | null = null, revokeOnCatalog = false; const mutations: string[] = [];
  vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(async (raw, options) => {
    const url = new URL(raw), method = options?.method ?? "GET"; let body: unknown;
    expect(options?.redirect).toBe("manual");
    if (url.origin === "https://plex.tv") body = { id: 7 };
    else {
      expect(url.origin).toBe("https://configured.example"); expect(options?.headers?.["X-Plex-Token"]).toBe("disposable-token");
      if (url.pathname === "/identity") body = { MediaContainer: { machineIdentifier: "a".repeat(32) } };
      else if (url.pathname === "/library/sections") body = { MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Configured films" }] } };
      else if (url.pathname === "/library/sections/1/all") {
        if (revokeOnCatalog) await f.db.updateTable("users").set({ role: "user" }).where("role", "=", "admin").execute();
        body = { MediaContainer: { size: 3, offset: 0, totalSize: 3, Metadata: f.catalog.map(item => ({ ratingKey: item.id, type: "movie", Guid: [{ id: `tmdb://${item.tmdbId}` }] })) } };
      } else if (url.pathname === "/library/collections" && method === "POST") {
        mutations.push("create"); state = { title: url.searchParams.get("title")!, itemIds: url.searchParams.get("uri")!.split("/").at(-1)!.split(",") };
        body = { MediaContainer: { Metadata: [{ ratingKey: "900", type: "collection", title: state.title }] } };
      } else if (url.pathname === "/library/metadata/900") body = { MediaContainer: { Metadata: [{ ratingKey: "900", type: "collection", smart: false, librarySectionID: 1, subtype: "movie", title: state!.title, addedAt: 1700000000 }] } };
      else if (url.pathname === "/library/metadata/900/children") body = { MediaContainer: { offset: 0, size: state!.itemIds.length, totalSize: state!.itemIds.length, Metadata: state!.itemIds.map(id => ({ ratingKey: id })) } };
      else if (url.pathname === "/library/metadata/900/items" && method === "PUT") { mutations.push("add"); state!.itemIds = [...new Set([...state!.itemIds, ...url.searchParams.get("uri")!.split("/").at(-1)!.split(",")])]; body = {}; }
      else if (url.pathname.startsWith("/library/metadata/900/items/") && method === "DELETE") { mutations.push("remove"); state!.itemIds = state!.itemIds.filter(id => id !== url.pathname.split("/").at(-1)); body = {}; }
      else throw new Error("Unexpected disposable native collection request");
    }
    return { statusCode: 200, headers: {}, url: String(raw), body: Buffer.from(JSON.stringify(body)), json: () => body, text: () => JSON.stringify(body) } satisfies SafeResponse;
  });
  const app = await buildApp({ config, dbHandle: context!.handle, runtime });
  try {
    await app.ready(); const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-collections-password" } }); expect(setup.statusCode, setup.body).toBe(200);
    const headers = { cookie: `mediarr_session=${setup.cookies.find(cookie => cookie.name === "mediarr_session")!.value}` }, base = `/api/v1/integrations/${f.integrationId}/media-collections`;
    await runtime.mode.setObserve(true);
    const preview = await app.inject({ method: "POST", url: `${base}/preview`, headers, payload: { sourceKind: "collection", sourceId: f.sourceId, domain: "movie", libraryId: "1", autoEnabled: true } });
    expect(preview.statusCode, preview.body).toBe(200); expect(preview.json()).toMatchObject({ status: "ready", memberCount: 2, additions: 2, removals: 0 }); expect(preview.body).not.toMatch(/disposable-token|configured\.example|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
    expect([403, 503]).toContain((await app.inject({ method: "POST", url: `${base}/publish`, headers, payload: { previewToken: preview.json().previewToken } })).statusCode); expect(mutations).toEqual([]);
    await runtime.mode.setObserve(false);
    const queued = await app.inject({ method: "POST", url: `${base}/publish`, headers, payload: { previewToken: preview.json().previewToken } }); expect(queued.statusCode, queued.body).toBe(202);
    const drain = async () => { await runtime.engine.start(); await vi.waitFor(async () => expect(await f.db.selectFrom("jobs").select("id").where("type", "like", "media-collections.%").where("status", "in", ["queued", "running"]).execute()).toEqual([]), { timeout: 15_000, interval: 25 }); await runtime.engine.stop();
      expect(await f.db.selectFrom("jobs").select(["type", "error"]).where("type", "like", "media-collections.%").where("status", "=", "failed").execute()).toEqual([]); };
    await drain(); expect(mutations).toEqual(["create"]);
    await f.collections.replaceMembers(f.sourceId, f.members([0, 2])); await runtime.engine.enqueue("media-collections.sweep", {}, { maxAttempts: 1 }); await drain();
    expect(state!.itemIds.slice().sort()).toEqual(["42", "44"]); expect(mutations).toEqual(["create", "remove", "add"]);
    const ruleId = queued.json().ruleId, status = await app.inject({ url: `/api/v1/media-collections/${ruleId}`, headers }); expect(status.statusCode, status.body).toBe(200); expect(status.json()).toMatchObject({ status: "ready", autoEnabled: true, operation: { status: "completed" } });
    const disabled = await app.inject({ method: "POST", url: `/api/v1/media-collections/${ruleId}/disable`, headers, payload: { expectedRevision: status.json().revision, retire: true } }); expect(disabled.statusCode, disabled.body).toBe(200); expect(disabled.json()).toMatchObject({ status: "retired", autoEnabled: false }); expect(mutations).toHaveLength(3);
    expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    revokeOnCatalog = true; const revoked = await app.inject({ method: "POST", url: `${base}/preview`, headers, payload: { sourceKind: "collection", sourceId: f.sourceId, domain: "movie", libraryId: "1" } });
    expect(revoked.statusCode, revoked.body).toBe(403); expect(mutations).toHaveLength(3);
  } finally { await runtime.engine.stop(); await app.close(); await rm(directory, { recursive: true, force: true }); }
}, 35_000);
it("creates only owned collections, follows an opted-in source change, and keeps lost native acknowledgements non-replayable", async () => {
  const f = await fixture(), stale = await f.preview(undefined, true);
  await f.collections.update(f.sourceId, { title: "Current reviewed source" });
  await expect(f.queue(stale.previewToken!)).rejects.toThrow("review");
  expect(await f.db.selectFrom("media_server_collection_operations").selectAll().execute()).toEqual([]);
  const first = await f.preview(undefined, true); expect(first.status).toBe("ready"); const queued = await f.queue(first.previewToken!); await f.finish(queued.jobId);
  expect(f.commands).toEqual(["create"]); expect(f.state()?.itemIds).toEqual(["42", "43"]);
  const unavailable = vi.spyOn(f.native, "read").mockRejectedValueOnce(new Error("Current native snapshot unavailable"));
  expect(await f.preview(queued.ruleId, true)).toMatchObject({ status: "held", previewToken: null, currentMemberCount: null, additions: null, removals: null });
  unavailable.mockRestore();
  const creation = await f.db.selectFrom("media_server_collection_operations").select("native_after_json").where("id", "=", queued.operationId).executeTakeFirstOrThrow();
  await f.db.updateTable("media_server_collection_operations").set({ native_after_json: null }).where("id", "=", queued.operationId).execute();
  await expect(f.preview(queued.ruleId, true)).rejects.toThrow("creation receipt");
  await f.db.updateTable("media_server_collection_operations").set({ native_after_json: creation.native_after_json }).where("id", "=", queued.operationId).execute();
  await f.collections.replaceMembers(f.sourceId, f.members([0, 2]));
  const sweepId = await f.engine.enqueue("media-collections.sweep", {}, { maxAttempts: 1 });
  await f.engine.start(); await vi.waitFor(() => expect(f.state()?.itemIds).toEqual(["42", "44"]), { timeout: 5000, interval: 20 });
  await vi.waitFor(async () => expect(await f.db.selectFrom("jobs").select("id").where("status", "in", ["queued", "running"]).execute()).toEqual([]), { timeout: 5000, interval: 20 }); await f.engine.stop();
  expect((await f.db.selectFrom("jobs").select("status").where("id", "=", sweepId).executeTakeFirstOrThrow()).status).toBe("succeeded"); expect(f.commands).toEqual(["create", "remove", "add"]);
  const unchangedSweep = await f.engine.enqueue("media-collections.sweep", {}, { maxAttempts: 1 }); await f.finish(unchangedSweep);
  expect(JSON.parse((await f.db.selectFrom("jobs").select("result").where("id", "=", unchangedSweep).executeTakeFirstOrThrow()).result!)).toMatchObject({ queued: 0, held: 0 });
  await f.db.updateTable("external_aliases").set({ verified_at: null }).where("identity_id", "=", f.identities[0]!).execute();
  const heldSweep = await f.engine.enqueue("media-collections.sweep", {}, { maxAttempts: 1 }); await f.finish(heldSweep);
  expect((await f.service.status(queued.ruleId)).status).toBe("held"); expect(f.commands).toHaveLength(3);
  await f.db.updateTable("external_aliases").set({ verified_at: nowIso() }).where("identity_id", "=", f.identities[0]!).execute();
  const validAgain = await f.engine.enqueue("media-collections.sweep", {}, { maxAttempts: 1 }); await f.finish(validAgain);
  expect((await f.service.status(queued.ruleId)).status).toBe("ready"); expect(f.commands).toHaveLength(3);
  await f.collections.replaceMembers(f.sourceId, f.members([0, 1])); const second = await f.preview(queued.ruleId, true), uncertain = await f.queue(second.previewToken!); f.loseAck(); await f.finish(uncertain.jobId);
  expect((await f.service.status(queued.ruleId)).operation).toMatchObject({ status: "uncertain", reasonCode: "native-outcome-uncertain" });
  const attempts = f.commands.length, replay = await f.engine.enqueue("media-collections.publish", { operationId: uncertain.operationId }, { actorUserId: f.actorId, maxAttempts: 1 }); await f.finish(replay, "failed"); expect(f.commands).toHaveLength(attempts);
  await expect(f.preview(queued.ruleId, true)).rejects.toThrow("review");
  expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  expect(await f.db.selectFrom("media_server_collection_operations").select("id").where("rule_id", "=", queued.ruleId).execute()).toHaveLength(3);
});
