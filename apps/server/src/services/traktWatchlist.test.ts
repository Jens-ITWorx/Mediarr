import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, IdentityRepository } from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { TombstoneService } from "@mediarr/metadata";
import { SafeHttpClient, type SafeResponse } from "@mediarr/networking";
import { permissiveBroker } from "@mediarr/effects/testing";
import { loadConfig } from "@mediarr/config";
import { TraktWatchlistNotSentError, type TraktWatchlistItem } from "@mediarr/integrations";
import { openTraktWatchlistSession, unlinkTrakt, type TraktCredentials } from "./trakt.js";
import { createTraktWatchlistService, enqueueTraktWatchlistAddition, runTraktWatchlistImport, runTraktWatchlistPublish, runTraktWatchlistSweep,
  projectTraktWatchlistSources, type TraktWatchlistEnqueue, type TraktWatchlistPort } from "./traktWatchlist.js";

let context: TestDbContext | undefined;
afterEach(async () => { vi.restoreAllMocks(); await context?.cleanup(); context = undefined; });
async function fixture() {
  context = await createSqliteTestDb(); const db = context.handle.db, now = nowIso(), actorId = randomUUID();
  await db.insertInto("users").values({ id: actorId, username: "watchlist-admin", password_hash: "disposable-unit-fixture", role: "admin", created_at: now, updated_at: now, disabled_at: null }).execute();
  const account = { accountUuid: "0123456789abcdef0123456789abcdef", linkRevision: randomUUID() };
  let linked = true, failAfterDispatch = false, refuse = false;
  const items: TraktWatchlistItem[] = [], sent: number[] = [];
  const port: TraktWatchlistPort = {
    current: async () => linked, commit: async work => { if (!linked) throw new Error("Unlinked"); return work(); }, account: async () => account,
    page: async kind => { const selected = items.filter(item => item.kind === kind); return { items: selected, page: 1, pageCount: 1, limit: 100, total: selected.length }; },
    add: async (item, before) => { await before(); if (refuse) throw new TraktWatchlistNotSentError(); sent.push(item.tmdbId); if (failAfterDispatch) throw new Error("Lost native acknowledgement"); return { added: true }; },
  };
  const options = { open: async () => linked ? port : null, authorize: async () => undefined }, service = createTraktWatchlistService(db, options);
  const engine = new JobEngine(db, { pollMs: 5, maxConcurrent: 1 });
  const enqueue: TraktWatchlistEnqueue = async (trx, type, payload, opts) => (await engine.enqueueInTransaction(trx, type, payload, opts)).id;
  engine.registerHandler("trakt.watchlist-sweep", ctx => runTraktWatchlistSweep(db, ctx, { ...options, enqueue }));
  engine.registerHandler("trakt.watchlist-import", ctx => runTraktWatchlistImport(db, ctx, options));
  engine.registerHandler("trakt.watchlist-publish", ctx => runTraktWatchlistPublish(db, ctx, options));
  const save = async (incomingEnabled: boolean, outgoingEnabled: boolean) => {
    const preview = await service.preview(actorId, "fixture-scope", async () => undefined);
    return service.save({ previewToken: preview.previewToken, expectedRevision: preview.revision, incomingEnabled, outgoingEnabled }, actorId, "fixture-scope", async () => undefined, enqueue, async () => undefined);
  };
  const drain = async () => {
    await engine.start();
    await vi.waitFor(async () => expect(await db.selectFrom("jobs").select("id").where("status", "in", ["queued", "running"]).execute()).toEqual([]), { timeout: 10_000, interval: 20 });
    await engine.stop();
    const failed = await db.selectFrom("jobs").select(["type", "error"]).where("status", "=", "failed").execute(); expect(failed).toEqual([]);
  };
  return { db, actorId, account, port, items, sent, options, service, engine, enqueue, save, drain,
    unlink: () => { linked = false; }, loseAck: () => { failAfterDispatch = true; }, refuse: () => { refuse = true; } };
}
it("imports exact account IDs into Wanted with per-item provenance, preserving same-title identities and deliberate removals", async () => {
  const f = await fixture();
  const wrong = await new MovieRepository(f.db).create({ title: "Same title", year: 2026, monitored: false });
  await new IdentityRepository(f.db).setExternalAlias(wrong, { provider: "tmdb", namespace: "movie", value: "900" });
  const conflicted = await new MovieRepository(f.db).create({ title: "Conflict must not enable monitoring", year: 2026, monitored: false });
  await new IdentityRepository(f.db).setExternalAlias(conflicted, { provider: "tmdb", namespace: "movie", value: "13" });
  for (const value of ["13", "14"]) await f.db.insertInto("identity_conflicts").values({ id: randomUUID(), provider: "tmdb", namespace: "movie", value,
    identity_a: conflicted, identity_b: randomUUID(), status: "open", resolution: null, detected_at: nowIso(), resolved_at: null }).execute();
  f.items.push({ kind: "movie", traktId: 1, tmdbId: 10, title: "Same title", year: 2026 },
    { kind: "movie", traktId: 2, tmdbId: 11, title: "Same title", year: 2026 },
    { kind: "movie", traktId: 3, tmdbId: null, title: "Unresolved", year: 2026 },
    { kind: "movie", traktId: 4, tmdbId: 12, title: "Deliberately removed", year: 2026 },
    { kind: "movie", traktId: 5, tmdbId: 13, title: "Conflict must not enable monitoring", year: 2026 },
    { kind: "movie", traktId: 6, tmdbId: 14, title: "Conflict must not create an identity", year: 2026 });
  await new TombstoneService(f.db).record({ title: "Deliberately removed", reason: "manually_deleted" });
  const saved = await f.save(true, false); await f.drain();
  const movies = await f.db.selectFrom("movies").select(["identity_id", "monitored"]).execute();
  expect(movies).toHaveLength(4); expect(movies.find(movie => movie.identity_id === wrong)?.monitored).toBe(0);
  expect(movies.find(movie => movie.identity_id === conflicted)?.monitored).toBe(0);
  expect(await new IdentityRepository(f.db).findByExternalAlias("tmdb", "movie", "14")).toEqual([]);
  const snapshots = await f.db.selectFrom("list_items").select(["external_key", "resolved_identity_id"]).where("source_id", "=", saved.movieSourceId!).execute();
  expect(snapshots.filter(item => item.resolved_identity_id)).toHaveLength(2);
  expect(snapshots.find(item => item.external_key === "trakt:3")?.resolved_identity_id).toBeNull();
  expect(await f.db.selectFrom("external_aliases").select("identity_id").where("provider", "=", "import-list").execute()).toHaveLength(2);
  expect(await f.db.selectFrom("trakt_watchlist_operations").selectAll().execute()).toEqual([]);
  f.items.length = 0; await f.service.enqueueSync(async () => undefined, f.enqueue); await f.drain();
  expect(await f.db.selectFrom("movies").select("identity_id").execute()).toHaveLength(4);
  const importedId = snapshots.find(item => item.external_key === "tmdb:10")!.resolved_identity_id!;
  f.unlink();
  expect(await projectTraktWatchlistSources(f.db, [{ kind: "movie", id: importedId }, { kind: "movie", id: wrong }]))
    .toEqual(new Map([[`movie:${importedId}`, [{ kind: "trakt-watchlist", sourceId: saved.movieSourceId }]]]));
  expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
});
it("atomically queues new canonical additions, records an uncertain native outcome and refuses replay", async () => {
  const f = await fixture(); await f.save(false, true); await f.drain();
  const add = async (tmdb: string) => f.db.transaction().execute(async trx => {
    const id = await new MovieRepository(trx).create({ title: `Recorded ${tmdb}`, monitored: true });
    await new IdentityRepository(trx).setExternalAlias(id, { provider: "tmdb", namespace: "movie", value: tmdb });
    return enqueueTraktWatchlistAddition(trx, { identityId: id, kind: "movie" }, f.enqueue);
  });
  const first = await add("20"); await f.drain(); expect(f.sent).toEqual([20]);
  expect(await f.db.selectFrom("trakt_watchlist_operations").select("status").where("id", "=", first!).executeTakeFirst()).toEqual({ status: "completed" });
  f.loseAck(); const lost = await add("21"); await f.drain(); expect(f.sent).toEqual([20, 21]);
  expect(await f.db.selectFrom("trakt_watchlist_operations").select("status").where("id", "=", lost!).executeTakeFirst()).toEqual({ status: "uncertain" });
  const renewed = await f.save(false, true); await f.drain();
  const renewal = await f.db.selectFrom("jobs").select("result").where("idempotency_key", "=", `trakt-watchlist-save:${renewed.revision}`).executeTakeFirstOrThrow();
  expect(JSON.parse(renewal.result!)).toMatchObject({ queued: 0, continued: false });
  expect(f.sent).toEqual([20, 21]);
  expect((await f.service.status()).operations.map(operation => operation.status)).toContain("uncertain");
  const conflicted = await add("22"), conflictedIdentity = (await new IdentityRepository(f.db).findByExternalAlias("tmdb", "movie", "22"))[0]!;
  await f.db.insertInto("identity_conflicts").values({ id: randomUUID(), provider: "tmdb", namespace: "movie", value: "22", identity_a: conflictedIdentity, identity_b: randomUUID(), status: "open", resolution: null, detected_at: nowIso(), resolved_at: null }).execute();
  await f.drain(); expect(f.sent).toEqual([20, 21]);
  expect(await f.db.selectFrom("trakt_watchlist_operations").select("status").where("id", "=", conflicted!).executeTakeFirst()).toEqual({ status: "needs_review" });
  const replayId = await f.engine.enqueue("trakt.watchlist-publish", { operationId: lost }, { actorUserId: f.actorId, maxAttempts: 1 });
  // A different job cannot claim this receipt; no second native request is made.
  await f.engine.start(); await vi.waitFor(async () => expect(await f.db.selectFrom("jobs").select("status").where("id", "=", replayId).executeTakeFirst()).toEqual({ status: "failed" }), { timeout: 3000 }); await f.engine.stop();
  expect(f.sent).toEqual([20, 21]);
});
it("keeps the opaque auth session bound to the original account generation and strips caller credentials", async () => {
  const values: Record<string, string> = { TRAKT_CLIENT_ID: "fixture-client", TRAKT_ACCESS_TOKEN: "fixture-access", TRAKT_TOKEN_EXPIRES_AT: "2030-01-01T00:00:00Z", TRAKT_LINK_REVISION: randomUUID() };
  const credentials: TraktCredentials = { resolve: async (_provider, key) => values[key] || null, set: async (_provider, secrets) => { Object.assign(values, secrets); } };
  let requests = 0;
  const http = new SafeHttpClient({ allowPrivateHosts: [] });
  vi.spyOn(http, "request").mockImplementation(async (url, options) => {
    requests++; expect(options?.redirect).toBe("manual"); expect(options?.headers?.authorization).toBe("Bearer fixture-access");
    const body = { user: { ids: { uuid: "0123456789abcdef0123456789abcdef" } } };
    return { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify(body)), url: String(url), json: () => body, text: () => "" } satisfies SafeResponse;
  });
  const opened = await openTraktWatchlistSession(http, credentials); expect(opened).not.toBeNull();
  await expect(opened!.session.request("/sync/watchlist", { method: "POST", body: '{"movies":[{"ids":{"tmdb":20}}]}' })).rejects.toThrow("before transport");
  expect((await opened!.client.account()).linkRevision).toMatch(/^[a-f0-9]{64}$/);
  values.TRAKT_CLIENT_ID = "replacement-application";
  await expect(opened!.client.account()).rejects.toThrow("evidence");
  values.TRAKT_CLIENT_ID = "fixture-client";
  await unlinkTrakt(credentials);
  await expect(opened!.client.add({ kind: "movie", tmdbId: 20, accountUuid: "0123456789abcdef0123456789abcdef" }, () => permissiveBroker().require("EXTERNAL_MUTATION", "trakt.watchlist-publish"))).rejects.toThrow("before transport");
  expect(requests).toBe(1);
});
it("uses the actual authenticated Observe preview, guarded policy API and runtime native jobs in both directions", async () => {
  const [{ buildApp }, { createRuntime }] = await Promise.all([import("../app.js"), import("./runtime.js")]);
  context = await createSqliteTestDb(); const db = context.handle.db, directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-trakt-watchlist-"));
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory }), runtime = createRuntime(db, { dataDir: directory, appConfig: config, masterKey: "disposable-trakt-watchlist-key-at-least-32-characters" });
  runtime.metadataGovernor.setPolicy("trakt-watchlist", { minIntervalMs: 0, foregroundPerMinute: 1000, backgroundPerMinute: 1000 });
  const accountUuid = "0123456789abcdef0123456789abcdef", linkRevision = randomUUID(), sent: unknown[] = []; let revokeOnAccount = false;
  vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(async (raw, options) => {
    const url = new URL(raw), headers: SafeResponse["headers"] = {}; let value: unknown, statusCode = 200;
    expect(url.origin).toBe("https://api.trakt.tv"); expect(options?.redirect).toBe("manual"); expect(options?.headers?.authorization).toBe("Bearer fixture-access");
    if (url.pathname === "/users/settings") { if (revokeOnAccount) await db.updateTable("users").set({ role: "user" }).where("role", "=", "admin").execute(); value = { user: { ids: { uuid: accountUuid } } }; }
    else if (url.pathname.startsWith("/sync/watchlist/")) {
      value = url.pathname.includes("/movies/") ? [{ type: "movie", movie: { title: "Exact imported movie", year: 2026, ids: { trakt: 1, tmdb: 10 } } }] : [];
      Object.assign(headers, { "x-pagination-page": "1", "x-pagination-limit": "100", "x-pagination-page-count": Array.isArray(value) && value.length ? "1" : "0", "x-pagination-item-count": Array.isArray(value) ? String(value.length) : "0" });
    } else if (url.pathname === "/sync/watchlist" && options?.method === "POST") {
      const body: unknown = JSON.parse(String(options.body)); sent.push(body);
      value = { added: { movies: 1, shows: 0, seasons: 0, episodes: 0 }, existing: { movies: 0, shows: 0, seasons: 0, episodes: 0 }, not_found: {} }; statusCode = 201;
    } else throw new Error("Unexpected disposable native request");
    return { statusCode, headers, body: Buffer.from(JSON.stringify(value)), url: String(raw), json: () => value, text: () => JSON.stringify(value) };
  });
  const app = await buildApp({ config, dbHandle: context.handle, runtime });
  try {
    await app.ready(); const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-watchlist-password" } });
    expect(setup.statusCode, setup.body).toBe(200);
    const headers = { cookie: `mediarr_session=${setup.cookies.find(cookie => cookie.name === "mediarr_session")!.value}` }, base = "/api/v1/integrations/trakt/watchlist";
    await runtime.mode.setObserve(false);
    await runtime.metadataCredentials.set("trakt", { TRAKT_CLIENT_ID: "fixture-client", TRAKT_ACCESS_TOKEN: "fixture-access", TRAKT_TOKEN_EXPIRES_AT: "2030-01-01T00:00:00Z", TRAKT_LINK_REVISION: linkRevision });
    expect((await db.selectFrom("metadata_provider_credentials").select("secrets").where("provider", "=", "trakt").executeTakeFirstOrThrow()).secrets).not.toContain("fixture-access");
    await runtime.mode.setObserve(true);
    const preview = await app.inject({ method: "POST", url: `${base}/preview`, headers, payload: {} }); expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.body).not.toMatch(/fixture-access|fixture-client|0123456789abcdef0123456789abcdef/);
    const body = { previewToken: preview.json().previewToken, expectedRevision: null, incomingEnabled: true, outgoingEnabled: true };
    expect([403, 503]).toContain((await app.inject({ method: "PUT", url: base, headers, payload: body })).statusCode);
    expect(await db.selectFrom("trakt_watchlist_settings").selectAll().execute()).toEqual([]);
    await runtime.mode.setObserve(false);
    const saved = await app.inject({ method: "PUT", url: base, headers, payload: body }); expect(saved.statusCode, saved.body).toBe(200);
    const drain = async () => {
      await runtime.engine.start(); await vi.waitFor(async () => expect(await db.selectFrom("jobs").select("id").where("type", "like", "trakt.watchlist-%").where("status", "in", ["queued", "running"]).execute()).toEqual([]), { timeout: 15_000, interval: 30 }); await runtime.engine.stop();
      expect(await db.selectFrom("jobs").select(["type", "error"]).where("type", "like", "trakt.watchlist-%").where("status", "=", "failed").execute()).toEqual([]);
    };
    await drain(); const imported = await new IdentityRepository(db).findByExternalAlias("tmdb", "movie", "10"); expect(imported).toHaveLength(1); expect(sent).toEqual([]);
    const wanted = await app.inject({ url: "/api/v1/wanted?state=missing&domain=movie&limit=50", headers });
    expect(wanted.statusCode, wanted.body).toBe(200);
    expect(wanted.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ id: imported[0], sources: [{ kind: "trakt-watchlist", sourceId: saved.json().movieSourceId }] })]));
    await db.transaction().execute(async trx => {
      const id = await new MovieRepository(trx).create({ title: "Exact local addition", monitored: true });
      await new IdentityRepository(trx).setExternalAlias(id, { provider: "tmdb", namespace: "movie", value: "20" });
      await enqueueTraktWatchlistAddition(trx, { identityId: id, kind: "movie" }, async (transaction, type, payload, opts) => (await runtime.engine.enqueueInTransaction(transaction, type, payload, opts)).id);
    });
    await drain(); expect(sent).toEqual([{ movies: [{ ids: { tmdb: 20 } }] }]);
    const status = await app.inject({ url: base, headers }); expect(status.statusCode, status.body).toBe(200); expect(status.json().operations[0]).toMatchObject({ status: "completed", reasonCode: "added" });
    expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    revokeOnAccount = true;
    const revoked = await app.inject({ method: "POST", url: `${base}/preview`, headers, payload: {} });
    expect(revoked.statusCode, revoked.body).toBe(403); expect(revoked.body).not.toContain(accountUuid); expect(sent).toHaveLength(1);
  } finally { await runtime.engine.stop(); await app.close(); await rm(directory, { recursive: true, force: true }); }
}, 30_000);
