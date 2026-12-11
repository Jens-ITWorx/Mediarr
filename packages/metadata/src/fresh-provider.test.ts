import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { MetadataOrchestrator, type MetadataProvider } from "./orchestrator.js";
import {
  CircuitOpenError,
  makeResilient,
  MetadataCache,
  ProviderHealthStore,
} from "./resilient.js";
import { ProviderGovernor } from "./governance.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});
const lookup = { domain: "music", aliasValue: "album-id" };
const old = { fields: { title: "Cached" } };
const live = { fields: { title: "Live" } };
function setup() {
  const fetch = vi.fn<MetadataProvider["fetch"]>().mockResolvedValue(live);
  const inner: MetadataProvider = { key: "test", domains: ["music"], fetch };
  const key = MetadataCache.key(inner.key, lookup.domain, lookup);
  const cache = new MetadataCache(ctx.handle.db);
  return { inner, fetch, key, cache };
}

it.each([60000, -1000, -100000])(
  "fresh bypasses cache TTL %i, awaits live and updates cache",
  async (ttl) => {
    const { inner, fetch, key, cache } = setup();
    await cache.put(key, inner.key, lookup.domain, old, ttl);
    const wrapped = makeResilient(inner, ctx.handle.db, {
      retries: 0,
      staleWhileRevalidateMs: 5000,
    });
    expect(await wrapped.fetch(lookup, { fresh: true })).toEqual(live);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await cache.get(key))?.payload).toEqual(live);
  }
);

it("fresh refuses an open circuit even with a valid cache", async () => {
  const { inner, fetch, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, 60000);
  await new ProviderHealthStore(ctx.handle.db).recordFailure(inner.key, "offline", 1, 60000);
  const wrapped = makeResilient(inner, ctx.handle.db);
  await expect(wrapped.fetch(lookup, { fresh: true })).rejects.toBeInstanceOf(CircuitOpenError);
  expect(fetch).not.toHaveBeenCalled();
  expect(await wrapped.fetch(lookup)).toEqual(old);
});

it("fresh never falls back on provider error and retains failure telemetry", async () => {
  const { inner, fetch, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, -100000);
  fetch.mockRejectedValue(new Error("offline"));
  const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0, staleWhileRevalidateMs: 0 });
  await expect(wrapped.fetch(lookup, { fresh: true })).rejects.toThrow("offline");
  expect((await cache.get(key))?.payload).toEqual(old);
  expect((await new ProviderHealthStore(ctx.handle.db).list())[0]?.failCount).toBe(1);
  expect(await wrapped.fetch(lookup)).toEqual(old);
});

it("fresh does not hydrate malformed cached JSON", async () => {
  const { inner, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, 60000);
  await ctx.handle.db
    .updateTable("metadata_cache")
    .set({ payload: "invalid-json" })
    .where("cache_key", "=", key)
    .execute();
  expect(await makeResilient(inner, ctx.handle.db).fetch(lookup, { fresh: true })).toEqual(live);
});

it("fresh timeout refuses stale fallback", async () => {
  const { inner, fetch, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, 60000);
  fetch.mockImplementation(() => new Promise(() => {}));
  const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0, timeoutMs: 20 });
  await expect(wrapped.fetch(lookup, { fresh: true })).rejects.toThrow("timeout");
  expect((await cache.get(key))?.payload).toEqual(old);
  expect((await new ProviderHealthStore(ctx.handle.db).list())[0]?.failCount).toBe(1);
});

it("fresh cancellation aborts its sole live operation without fallback or failure accounting", async () => {
  const { inner, fetch, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, 60000);
  let providerSignal: AbortSignal | undefined;
  fetch.mockImplementation((_lookup, opts) => {
    providerSignal = opts?.signal;
    return new Promise(() => {});
  });
  const wrapped = makeResilient(inner, ctx.handle.db, { retries: 2 });
  const controller = new AbortController();
  const pending = wrapped.fetch(lookup, { fresh: true, signal: controller.signal }).then(
    (value) => ({ value }),
    (error) => ({ error: error as Error })
  );
  await vi.waitFor(() => expect(providerSignal).toBeDefined());
  controller.abort(new Error("cancelled"));
  expect(await pending).toEqual({ error: expect.objectContaining({ message: "cancelled" }) });
  await vi.waitFor(() => expect(providerSignal?.aborted).toBe(true));
  await expect(wrapped.fetch(lookup, { fresh: true, signal: controller.signal })).rejects.toThrow(
    "cancelled"
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await new ProviderHealthStore(ctx.handle.db).list()).toEqual([]);
  expect((await cache.get(key))?.payload).toEqual(old);
});

it("fresh shares an already running ordinary live request, not its cache fallback", async () => {
  const { inner, fetch, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, -100000);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  fetch.mockImplementation(async () => {
    await gate;
    return live;
  });
  const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0, staleWhileRevalidateMs: 0 });
  const ordinary = wrapped.fetch(lookup);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const fresh = wrapped.fetch(lookup, { fresh: true });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
  expect(await Promise.all([ordinary, fresh])).toEqual([live, live]);
});

it("fresh retains governor, retries, health and shared live requests", async () => {
  const { inner, fetch, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, 60000);
  fetch.mockRejectedValueOnce(new Error("transient"));
  const governor = new ProviderGovernor();
  governor.setPolicy(inner.key, {
    minIntervalMs: 0,
    foregroundPerMinute: 100,
    backgroundPerMinute: 100,
  });
  const schedule = vi.spyOn(governor, "schedule");
  const wrapped = makeResilient(inner, ctx.handle.db, { retries: 1, governor });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => wrapped.fetch(lookup, { fresh: true, priority: "foreground" }))
  );
  expect(results).toEqual(Array(5).fill(live));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(schedule).toHaveBeenCalledTimes(2);
  expect(schedule).toHaveBeenCalledWith(
    inner.key,
    "foreground",
    expect.any(Function),
    expect.any(AbortSignal)
  );
  expect((await new ProviderHealthStore(ctx.handle.db).list())[0]?.okCount).toBe(1);
});

it("cancelled fresh subscriber receives no cache while another live subscriber succeeds", async () => {
  const { inner, fetch, key, cache } = setup();
  await cache.put(key, inner.key, lookup.domain, old, 60000);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  fetch.mockImplementation(async () => {
    await gate;
    return live;
  });
  const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0 });
  const controller = new AbortController();
  const cancelled = wrapped.fetch(lookup, { fresh: true, signal: controller.signal });
  const outcome = cancelled.then(
    (value) => ({ value }),
    (error) => ({ error: error as Error })
  );
  const retained = wrapped.fetch(lookup, { fresh: true });
  try {
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort(new Error("cancelled"));
    expect(await outcome).toEqual({ error: expect.objectContaining({ message: "cancelled" }) });
  } finally {
    release();
  }
  expect(await retained).toEqual(live);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await new ProviderHealthStore(ctx.handle.db).list())[0]?.failCount).toBe(0);
});

it("fetchProvider forwards exact options to registered wrapper without catalog writes", async () => {
  const db = ctx.handle.db;
  const identities = new IdentityRepository(db);
  const id = await identities.create("movie");
  await identities.setExternalAlias(id, {
    provider: "test",
    namespace: "album",
    value: "original",
  });
  await new MetadataRepository(db).setField(id, "title", "Original", { provider: "manual" });
  const beforeAliases = await db.selectFrom("external_aliases").selectAll().execute();
  const beforeFields = await db.selectFrom("metadata_fields").selectAll().execute();
  const beforeIdentity = await db.selectFrom("media_identities").selectAll().execute();
  const { inner, fetch } = setup();
  fetch.mockResolvedValue({ ...live, aliases: [{ namespace: "album", value: "different" }] });
  const wrapped = makeResilient(inner, db, { retries: 0 });
  const wrapperFetch = vi.spyOn(wrapped, "fetch");
  const orchestrator = new MetadataOrchestrator(db);
  orchestrator.register(wrapped);
  const options = {
    priority: "foreground" as const,
    signal: new AbortController().signal,
    fresh: true,
  };
  expect((await orchestrator.fetchProvider("test", lookup, options)).fields).toEqual(live.fields);
  expect(wrapperFetch).toHaveBeenCalledWith(lookup, options);
  expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(beforeAliases);
  expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual(beforeFields);
  expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(beforeIdentity);
  expect(await db.selectFrom("metadata_field_candidates").selectAll().execute()).toEqual([]);
  await expect(orchestrator.fetchProvider("missing", lookup)).rejects.toThrow();
  await expect(orchestrator.fetchProvider("test", { domain: "book" })).rejects.toThrow();
  expect(wrapperFetch).toHaveBeenCalledTimes(1);
});
