import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  SearchPlanner,
  indexerServesDomain,
  indexersForDomain,
  parseDisabledDomains,
  type IndexerClient,
  type IndexerQuery,
  type RawRelease,
  type SearchIntent,
} from "@mediarr/indexers";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** ST045: an indexer switched off for one media domain is never asked for it, but still for others. */

function client(asked: string[], id: string): IndexerClient {
  return {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        tvSearch: { available: false, params: [] },
        movieSearch: { available: false, params: [] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] },
        categories: [],
      };
    },
    async search(_query: IndexerQuery): Promise<RawRelease[]> {
      asked.push(id);
      return [];
    },
  };
}

function row(overrides: Partial<IndexersTable>): IndexersTable {
  return {
    id: randomUUID(),
    name: `idx-${randomUUID().slice(0, 8)}`,
    protocol: "torznab",
    enabled: 1,
    priority: 0,
    url: "http://placeholder.invalid/api",
    api_key: null,
    categories: "[]",
    definition_id: null,
    settings: "{}",
    request_delay_ms: null,
    rate_limit_per_hour: null,
    query_limit_per_day: null,
    grab_limit_per_day: null,
    minimum_seeders: null,
    seed_ratio: null,
    seed_time_minutes: null,
    pack_seed_time_minutes: null,
    proxy: null,
    created_at: nowIso(),
    updated_at: nowIso(),
    ...overrides,
  };
}

describe("ST045 indexer domain switches in search", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("migration defaults every existing indexer to on for all domains", async () => {
    const legacy = row({ name: "legacy" });
    delete legacy.disabled_domains;
    await ctx.handle.db.insertInto("indexers").values(legacy).execute();
    const stored = await ctx.handle.db
      .selectFrom("indexers")
      .selectAll()
      .where("id", "=", legacy.id)
      .executeTakeFirstOrThrow();
    expect(stored.disabled_domains).toBe("[]");
    for (const domain of ["movie", "series", "music", "audiobook", "book", "comic"] as const)
      expect(indexerServesDomain(stored, domain)).toBe(true);
    // malformed storage never hides an indexer
    expect(parseDisabledDomains("not json")).toEqual([]);
    expect(parseDisabledDomains('["movie","bogus"]')).toEqual(["movie"]);
  });

  it("does not ask a book-only tracker for films, but still for books", async () => {
    const general = row({ name: "general" });
    const books = row({ name: "books-only", disabled_domains: JSON.stringify(["movie", "series"]) });
    const off = row({ name: "off", enabled: 0 });
    for (const indexer of [general, books, off])
      await ctx.handle.db.insertInto("indexers").values(indexer).execute();

    expect((await indexersForDomain(ctx.handle.db, "movie")).map((r) => r.name)).toEqual(["general"]);
    expect((await indexersForDomain(ctx.handle.db, "book")).map((r) => r.name).sort()).toEqual([
      "books-only",
      "general",
    ]);
    // anime follows the series switch; domains without a switch are unaffected
    expect((await indexersForDomain(ctx.handle.db, "anime")).map((r) => r.name)).toEqual(["general"]);
    expect((await indexersForDomain(ctx.handle.db, "adult")).map((r) => r.name).sort()).toEqual([
      "books-only",
      "general",
    ]);

    const asked: string[] = [];
    const clients = new Map([
      [general.id, client(asked, "general")],
      [books.id, client(asked, "books-only")],
    ]);
    const planner = new SearchPlanner(ctx.handle.db, (indexer) => clients.get(indexer.id)!);
    const movie: SearchIntent = { domain: "movie", granularity: "item", title: "Some Film", year: 2020 };
    // Even a caller that passes every indexer cannot reach one that is off for the domain.
    const filmSearch = await planner.search(movie, [general, books], { fresh: true });
    expect(asked).toEqual(["general"]);
    expect(filmSearch.plan.map((p) => p.indexerName)).toEqual(["general"]);
    expect(filmSearch.searchComplete).toBe(true);

    asked.length = 0;
    await planner.search({ domain: "book", granularity: "item", title: "Some Book" }, [general, books], {
      fresh: true,
    });
    expect(asked.sort()).toEqual(["books-only", "general"]);
  });
});

describe("ST045 indexer domain switches through the guarded route", () => {
  let app: FastifyInstance;
  let ctx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-indexer-domains-"));
    ctx = await createSqliteTestDb();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
    app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  });

  afterEach(async () => {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) => {
    const options: InjectOptions = { method, url: `/api/v1${url}`, headers: { cookie } };
    if (payload !== undefined) options.payload = payload as Record<string, unknown>;
    return app.inject(options);
  };

  it("stores, lists and logs a per-domain switch; rejects unknown domains; Observe holds it", async () => {
    expect(
      (await api("PUT", "/operations/mode", { mode: "normal" })).statusCode
    ).toBe(200);
    const created = await api("POST", "/indexers", {
      name: "Book tracker",
      protocol: "torznab",
      url: "https://indexer.example/api",
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().id as string;
    const listing = async () =>
      (await api("GET", "/indexers")).json().indexers.find((item: { id: string }) => item.id === id);
    expect(await listing()).toMatchObject({ disabledDomains: [] });

    expect((await api("PUT", `/indexers/${id}`, { disabledDomains: ["series", "movie", "movie"] })).statusCode).toBe(200);
    expect(await listing()).toMatchObject({ disabledDomains: ["movie", "series"] });
    // an unrelated edit preserves the switches
    expect((await api("PUT", `/indexers/${id}`, { name: "Book tracker 2" })).statusCode).toBe(200);
    expect(await listing()).toMatchObject({ disabledDomains: ["movie", "series"] });
    expect((await api("PUT", `/indexers/${id}`, { disabledDomains: ["podcast"] })).statusCode).toBe(400);

    const log = await ctx.handle.db
      .selectFrom("settings_change_log")
      .selectAll()
      .where("area", "=", "indexers")
      .where("method", "=", "PUT")
      .execute();
    expect(log.some((entry) => JSON.parse(entry.fields).includes("disabledDomains"))).toBe(true);

    expect((await api("PUT", `/indexers/${id}`, { disabledDomains: [] })).statusCode).toBe(200);
    expect(await listing()).toMatchObject({ disabledDomains: [] });

    // The switch is a guarded mutation: Observe denies it and nothing changes.
    expect((await api("PUT", "/operations/observe", { enabled: true })).statusCode).toBe(200);
    expect((await api("PUT", `/indexers/${id}`, { disabledDomains: ["book"] })).statusCode).not.toBe(200);
    expect(await listing()).toMatchObject({ disabledDomains: [] });
  });
});
