import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { Observatory } from "@mediarr/indexers";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createIndexerServices } from "./routes/indexers.js";
import { retestPausedIndexers } from "./services/indexerRetest.js";
import * as preparedAccounts from "./services/preparedAccounts.js";

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-indexer-config-"));
  ctx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
  app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  const normal = await app.inject({
    method: "PUT",
    url: "/api/v1/operations/mode",
    headers: { cookie },
    payload: { mode: "normal" },
  });
  expect(normal.statusCode).toBe(200);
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

describe("indexer configuration lifecycle", () => {
  it("round-trips a bounded request timeout, preserves omission and explicitly clears it", async () => {
    const created = await api("POST", "/indexers", {
      name: "Slow public provider", protocol: "torznab", url: "https://indexer.example/api",
      requestTimeoutMs: 90_000, settings: { unrelated: "retained" }, apiKey: "timeout-test-secret",
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().id as string;
    const listing = async () => (await api("GET", "/indexers")).json().indexers
      .find((row: { id: string }) => row.id === id);
    expect(await listing()).toMatchObject({ requestTimeoutMs: 90_000, hasApiKey: true });
    const stored = await ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect((await api("PUT", `/indexers/${id}`, { name: "Renamed" })).statusCode).toBe(200);
    expect((await api("PUT", `/indexers/${id}`, { settings: { unrelated: "changed" } })).statusCode).toBe(200);
    expect(await listing()).toMatchObject({ requestTimeoutMs: 90_000 });
    expect((await api("PUT", `/indexers/${id}`, { requestTimeoutMs: null })).statusCode).toBe(200);
    expect(await listing()).toMatchObject({ requestTimeoutMs: null });
    const cleared = await ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(cleared.api_key).toBe(stored.api_key);
    expect(JSON.parse(cleared.settings)).toMatchObject({ unrelated: "changed" });
    expect(JSON.parse(cleared.settings)).not.toHaveProperty("mediarrRequestTimeoutMs");
    expect(JSON.stringify(await listing())).not.toContain("timeout-test-secret");
  });

  it("refuses out-of-range or malformed configured request budgets", async () => {
    for (const requestTimeoutMs of [0, 999, 120_001, 1000.5, "90000"]) {
      expect((await api("POST", "/indexers", {
        name: "Invalid timeout", protocol: "torznab", url: "https://indexer.example/api", requestTimeoutMs,
      })).statusCode).toBe(400);
    }
    expect((await api("POST", "/indexers", {
      name: "Invalid stored setting", protocol: "torznab", url: "https://indexer.example/api",
      settings: { mediarrRequestTimeoutMs: "Infinity" },
    })).statusCode).toBe(400);
  });

  it("counts only enabled indexers with the same configured transport as replacements", async () => {
    const add = async (protocol: string, releaseProtocol?: string) => {
      const created = await api("POST", "/indexers", {
        name: protocol, protocol, url: "https://indexer.example/api", releaseProtocol,
      });
      expect(created.statusCode, created.body).toBe(200);
      return created.json().id as string;
    };
    const last = async (id: string) => (await api("GET", `/indexers/${id}/dependencies`)).json().lastOfItsKind;
    const direct = await add("getcomics");
    const torrent = await add("torznab");
    const nzb = await add("newznab");
    const rss = await add("rss", "usenet");
    expect(await last(direct)).toBe(true);
    expect(await last(torrent)).toBe(true);
    expect(await last(nzb)).toBe(false);
    expect(await last(rss)).toBe(false);
    expect((await api("PUT", `/indexers/${rss}`, { enabled: false })).statusCode).toBe(200);
    expect(await last(nzb)).toBe(true);
  });

  it("persists an explicit RSS transport and keeps legacy RSS unknown until declared", async () => {
    const created = await api("POST", "/indexers", {
      name: "Legacy RSS", protocol: "rss", url: "https://rss.example/feed",
      settings: { feedSetting: "keep" },
    });
    expect(created.statusCode).toBe(200);
    const { id } = created.json() as { id: string };
    const listed = async () => ((await api("GET", "/indexers")).json() as {
      indexers: { id: string; releaseProtocol: string }[];
    }).indexers.find((row) => row.id === id)?.releaseProtocol;
    expect(await listed()).toBe("unknown");
    expect((await api("PUT", `/indexers/${id}`, { releaseProtocol: "torrent" })).statusCode).toBe(200);
    expect(await listed()).toBe("torrent");
    const stored = await ctx.handle.db.selectFrom("indexers").select("settings").where("id", "=", id).executeTakeFirstOrThrow();
    expect(stored.settings).toContain("torrent");
    expect(stored.settings).toContain("keep");
    const feed = http.createServer((_req, res) => res.end(`<rss><channel><item><title>Fixture</title><link>magnet:?xt=urn:btih:abc</link></item></channel></rss>`));
    await new Promise<void>((resolve) => feed.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(feed.address() as AddressInfo).port}/feed`;
      const configured = await createIndexerServices(ctx.handle.db, { allowPrivateHosts: ["127.0.0.1"] }).clientFor({
        ...(await ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow()), url,
      });
      expect((await configured.search({ mode: "search" }))[0]?.protocol).toBe("torrent");
    } finally {
      await new Promise<void>((resolve) => feed.close(() => resolve()));
    }
    expect((await api("PUT", `/indexers/${id}`, { name: "Renamed" })).statusCode).toBe(200);
    expect(await listed()).toBe("torrent");
    expect((await api("PUT", `/indexers/${id}`, { releaseProtocol: null })).statusCode).toBe(200);
    expect(await listed()).toBe("unknown");
    expect((await api("PUT", `/indexers/${id}`, { releaseProtocol: "direct" })).statusCode).toBe(400);
    expect((await api("PUT", `/indexers/${id}`, { settings: { mediarrReleaseProtocol: "usenet" } })).statusCode).toBe(400);
    expect((await api("POST", "/indexers", {
      name: "Invalid", protocol: "newznab", url: "https://example.invalid/api", releaseProtocol: "torrent",
    })).statusCode).toBe(400);
  });

  it("reports imported definition transport and updates it after a reviewed re-import", async () => {
    const yaml = `id: transport-fixture
name: Transport fixture
type: public
links: [https://definition.example]
caps:
  modes:
    search: [q]
search:
  paths:
    - path: /search
  rows:
    selector: items
  fields:
    title:
      selector: title
`;
    // Published definitions leave the transport out: they describe torrent sites.
    const imported = await api("POST", "/indexers/definitions/import", {
      yaml: yaml.replace("type: public", "type: public\nprotocol: usenet"),
    });
    expect(imported.json()).toMatchObject({ valid: true });
    const created = await api("POST", "/indexers", {
      name: "Definition", protocol: "definition", definitionId: "transport-fixture",
      url: "https://definition.example",
    });
    const { id } = created.json() as { id: string };
    const listed = async () => ((await api("GET", "/indexers")).json() as {
      indexers: { id: string; releaseProtocol: string }[];
    }).indexers.find((row) => row.id === id)?.releaseProtocol;
    expect(await listed()).toBe("usenet");
    const dependency = async () => (await api("GET", `/indexers/${id}/dependencies`)).json().lastOfItsKind;
    const declared = await api("POST", "/indexers/definitions/import", { yaml });
    expect(declared.json()).toMatchObject({ valid: true });
    expect(await dependency()).toBe(true);
    expect(await listed()).toBe("torrent");

    expect((await api("POST", `/indexers/${id}/test`)).json()).toMatchObject({
      ok: false, requiresSearchTest: true,
    });
    expect((await api("POST", "/indexers/test-all", { concurrency: 1 })).json()).toMatchObject({
      tested: 0, passed: 0, failed: 0, skipped: 1,
      results: [{ id, ok: false, requiresSearchTest: true }],
    });
    expect(await ctx.handle.db.selectFrom("indexer_events").select("id")
      .where("indexer_id", "=", id).where("kind", "=", "test").execute()).toEqual([]);

    const db = ctx.handle.db;
    const observatory = new Observatory(db);
    await observatory.recordTest(id, { ok: true, durationMs: 1 });
    expect(await observatory.health(id)).toMatchObject({ state: "untested", lastTestAt: null });
    expect((await observatory.summarize([id])).get(id)).toMatchObject({ state: "untested" });

    for (let attempt = 0; attempt < 3; attempt++) {
      await observatory.recordSearch(id, { ok: false, durationMs: 1, statusCode: 503 });
    }
    await db.updateTable("indexer_events").set({ occurred_at: new Date(Date.now() - 600_000).toISOString() })
      .where("indexer_id", "=", id).where("kind", "=", "search").execute();
    expect(await retestPausedIndexers({ db, observatory, fetchCapabilities: () => {
      throw new Error("Native definitions cannot be retested with static capabilities");
    } })).toEqual({ retested: [] });
    await observatory.recordSearch(id, { ok: true, durationMs: 1, resultCount: 1 });
    expect(await observatory.health(id)).toMatchObject({ results24h: 1 });
  });
  it("offers what a definition asks for, stores it per setting and never returns a secret", async () => {
    const imported = await api("POST", "/indexers/definitions/import", { yaml: `id: accountSite-1
name: Account site
type: private
links: [https://one.example/, https://two.example/]
caps: { modes: { search: [q] } }
settings:
  - { name: username, type: text, label: Username }
  - { name: password, type: password, label: Password }
  - { name: pin, type: password, label: Pin code }
  - { name: note, type: info, label: Note, default: Read me }
  - { name: sort, type: select, label: Sort, default: added, options: { added: Date, seeders: Seeders } }
login:
  path: login.php
  method: form
  inputs: { user: "{{ .Config.username }}", pass: "{{ .Config.password }}" }
search:
  paths: [{ path: browse }]
  rows: { selector: tr }
  fields:
    title: { selector: a }
` });
    expect(imported.json()).toMatchObject({ valid: true });

    // a proxied indexer becomes a direct one in place, keeping its limits
    const created = await api("POST", "/indexers", {
      name: "Account site", protocol: "torznab", url: "https://proxy.example/7/api", apiKey: "proxy-secret", queryLimitPerDay: 40,
    });
    const { id } = created.json() as { id: string };
    const saved = await api("PUT", `/indexers/${id}`, {
      protocol: "definition", definitionId: "accountSite-1", url: "https://one.example/", apiKey: null,
      definitionSettings: { username: "ann", password: "first-password", pin: "4711", sort: "seeders" },
    });
    expect(saved.statusCode).toBe(200);
    const settings = async () => (await api("GET", `/indexers/definitions/accountSite-1/settings?indexerId=${id}`));
    const shown = await settings();
    expect(shown.json()).toMatchObject({
      links: ["https://one.example/", "https://two.example/"], login: "form", prepared: [],
      settings: [
        { name: "username", type: "text", stored: true, value: "ann" },
        { name: "password", type: "password", stored: true, value: null },
        { name: "pin", type: "password", stored: true, value: null },
        { name: "sort", type: "select", default: "added", stored: true, value: "seeders", options: { added: "Date", seeders: "Seeders" } },
      ],
    });
    expect(shown.body).not.toMatch(/first-password|4711/);
    const row = async () => ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(await row()).toMatchObject({ protocol: "definition", api_key: null, query_limit_per_day: 40 });

    // changing one setting keeps the others; null clears one
    expect((await api("PUT", `/indexers/${id}`, { definitionSettings: { sort: null, username: "bea" } })).statusCode).toBe(200);
    expect(JSON.parse((await row()).settings)).toMatchObject({ username: "bea", password: expect.anything(), pin: expect.anything() });
    expect(JSON.parse((await row()).settings)).not.toHaveProperty("sort");
    expect((await settings()).json().settings.at(-1)).toMatchObject({ name: "sort", stored: false, value: null });

    // Mediarr's own reserved settings cannot be reached this way
    expect((await api("PUT", `/indexers/${id}`, { definitionSettings: { mediarrWebsiteUrl: "https://x.example" } })).statusCode).toBe(400);
    expect((await api("GET", "/indexers/definitions/none/settings")).statusCode).toBe(404);
  });
  it("takes the account prepared on the server for the old address, never showing it", async () => {
    await api("POST", "/indexers/definitions/import", { yaml: `id: prepared-site
name: Prepared site
type: private
links: [https://prepared.example/]
caps: { modes: { search: [q] } }
settings:
  - { name: username, type: text }
  - { name: password, type: password }
  - { name: sort, type: select, default: added, options: { added: Date } }
search:
  paths: [{ path: browse }]
  rows: { selector: tr }
  fields:
    title: { selector: a }
` });
    const relayed = async (name: string, number: number) => (await api("POST", "/indexers", {
      name, protocol: "torznab", url: `http://prowlarr.example:9696/${number}/api`, apiKey: "prowlarr-secret",
    })).json().id as string;
    const site = await relayed("Prepared site", 4), usenet = await relayed("Usenet site", 5), other = await relayed("Other", 6);
    const row = (id: string) => ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    const toSite = { protocol: "definition", definitionId: "prepared-site", url: "https://prepared.example/", preparedAccount: true };
    expect((await api("PUT", `/indexers/${site}`, toSite)).statusCode).toBe(409);

    const prepared = preparedAccounts.parsePreparedAccounts(Buffer.from(JSON.stringify({ accounts: [
      { kind: "indexer", url: "http://prowlarr.example:9696/4/api", settings: { username: "ann", password: "site-password", sort: "3", unknown: "x" } },
      { kind: "indexer", url: "http://prowlarr.example:9696/5/api", settings: { apiKey: "usenet-key" } },
    ] })))!;
    const reader = vi.spyOn(preparedAccounts, "preparedAccount").mockImplementation(async (kind, url) =>
      prepared.accounts.find((account) => account.kind === kind && account.url === url) ?? null);
    const used = vi.spyOn(preparedAccounts, "markPreparedAccountUsed").mockResolvedValue();
    try {
      const asked = await api("GET", `/indexers/definitions/prepared-site/settings?indexerId=${site}`);
      expect(asked.json().prepared).toEqual(["username", "password"]);
      expect(asked.body).not.toMatch(/site-password|ann/);
      const saved = await api("PUT", `/indexers/${site}`, toSite);
      expect(saved.statusCode, saved.body).toBe(200);
      // choices keep their own value, and Prowlarr's key does not travel to the site
      expect(await row(site)).toMatchObject({ protocol: "definition", api_key: null });
      expect(JSON.parse((await row(site)).settings)).toEqual({ username: "ann", password: "site-password" });

      expect((await api("PUT", `/indexers/${usenet}`, { protocol: "newznab", url: "https://usenet.example/api", preparedAccount: true })).statusCode).toBe(200);
      expect(await row(usenet)).toMatchObject({ protocol: "newznab", url: "https://usenet.example/api", api_key: "usenet-key" });
      expect(used).toHaveBeenCalledTimes(2);
      expect((await api("PUT", `/indexers/${other}`, { preparedAccount: true })).statusCode).toBe(409);
    } finally {
      reader.mockRestore();
      used.mockRestore();
    }
    const parse = (accounts: unknown) => preparedAccounts.parsePreparedAccounts(Buffer.from(JSON.stringify({ accounts })));
    expect(parse([{ kind: "indexer", url: "file:///x", settings: { a: "b" } }])).toBeNull();
    expect(parse([{ kind: "indexer", url: "http://a/1/api", settings: { mediarrWebsiteUrl: "b" } }])).toBeNull();
    expect(parse([{ kind: "slskd", url: "http://a", settings: { apiKey: "b" } }, { kind: "slskd", url: "http://a/", settings: { apiKey: "b" } }])).toBeNull();
  });
  it("reports corrupt RSS settings as an error without exposing stored values", async () => {
    const created = await api("POST", "/indexers", {
      name: "Corrupt RSS", protocol: "rss", url: "https://rss.example/feed",
    });
    const { id } = created.json() as { id: string };
    await ctx.handle.db.updateTable("indexers")
      .set({ settings: '{"password":"hidden-value","mediarrReleaseProtocol":"direct"}' })
      .where("id", "=", id).execute();
    const invalid = await api("GET", "/indexers");
    expect(invalid.statusCode).toBe(500);
    expect(invalid.json()).toMatchObject({ code: "INTERNAL", message: "Stored RSS indexer release protocol is invalid" });
    expect(invalid.body).not.toContain("hidden-value");
    await ctx.handle.db.updateTable("indexers")
      .set({ settings: '{"password":"hidden-value",' })
      .where("id", "=", id).execute();
    const malformed = await api("GET", "/indexers");
    expect(malformed.statusCode).toBe(500);
    expect(malformed.json()).toMatchObject({ code: "INTERNAL", message: "Stored RSS indexer settings could not be read" });
    expect(malformed.body).not.toContain("hidden-value");
  });
  it("reports malformed stored definition data as an error", async () => {
    const yaml = `id: corrupt-definition
name: Corrupt definition
type: public
links: [https://definition.example]
caps:
  modes:
    search: [q]
search:
  paths:
    - path: /search
  rows:
    selector: items
  fields:
    title:
      selector: title
`;
    expect((await api("POST", "/indexers/definitions/import", { yaml })).json()).toMatchObject({ valid: true });
    const created = await api("POST", "/indexers", {
      name: "Corrupt definition", protocol: "definition", definitionId: "corrupt-definition",
      url: "https://definition.example",
    });
    expect(created.statusCode).toBe(200);
    await ctx.handle.db.updateTable("indexer_definitions")
      .set({ yaml: "password: hidden-value\nmalformed: [" })
      .where("id", "=", "corrupt-definition").execute();
    const response = await api("GET", "/indexers");
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ code: "INTERNAL", message: "Configured indexer definition could not be read" });
    expect(response.body).not.toContain("hidden-value");
  });
  it("returns rich non-secret configuration and preserves/replaces/clears the API key explicitly", async () => {
    const created = await api("POST", "/indexers", {
      name: "Private tracker",
      protocol: "newznab",
      url: "https://indexer.example/api",
      apiKey: "first-secret",
      enabled: true,
      priority: 12,
      categories: [2000, 5000],
      requestDelayMs: 750,
      rateLimitPerHour: 120,
      queryLimitPerDay: 800,
      grabLimitPerDay: 80,
      minimumSeeders: 4,
      seedRatio: 1.5,
      seedTimeMinutes: 1440,
    });
    expect(created.statusCode).toBe(200);
    const { id } = created.json() as { id: string };

    const firstStored = await ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(firstStored.api_key).not.toBeNull();

    const listing = (await api("GET", "/indexers")).json() as { indexers: Record<string, unknown>[] };
    const row = listing.indexers.find((item) => item.id === id)!;
    expect(row).toMatchObject({
      name: "Private tracker",
      protocol: "newznab",
      releaseProtocol: "usenet",
      enabled: true,
      priority: 12,
      categories: [2000, 5000],
      requestDelayMs: 750,
      rateLimitPerHour: 120,
      queryLimitPerDay: 800,
      grabLimitPerDay: 80,
      minimumSeeders: 4,
      seedRatio: 1.5,
      seedTimeMinutes: 1440,
      hasApiKey: true,
    });
    expect(row).not.toHaveProperty("apiKey");
    expect(row).not.toHaveProperty("settings");
    expect(JSON.stringify(row)).not.toContain("first-secret");

    const preserve = await api("PUT", `/indexers/${id}`, {
      name: "Private tracker renamed",
      priority: 2,
      categories: [2000],
      enabled: false,
    });
    expect(preserve.statusCode).toBe(200);
    const preservedStored = await ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(preservedStored.api_key).toBe(firstStored.api_key);
    expect(preservedStored.enabled).toBe(0);

    const disabled = (await api("GET", "/indexers")).json() as { indexers: { id: string; state: string }[] };
    expect(disabled.indexers.find((item) => item.id === id)?.state).toBe("disabled");

    const replace = await api("PUT", `/indexers/${id}`, { apiKey: "second-secret", enabled: true });
    expect(replace.statusCode).toBe(200);
    const replacedStored = await ctx.handle.db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(replacedStored.api_key).not.toBeNull();
    expect(replacedStored.api_key).not.toBe(firstStored.api_key);
    const replacedListing = (await api("GET", "/indexers")).json() as { indexers: Record<string, unknown>[] };
    expect(JSON.stringify(replacedListing)).not.toContain("second-secret");

    const clear = await api("PUT", `/indexers/${id}`, { apiKey: null });
    expect(clear.statusCode).toBe(200);
    expect((await ctx.handle.db.selectFrom("indexers").select("api_key").where("id", "=", id).executeTakeFirstOrThrow()).api_key).toBeNull();
  });

  it("validates definition-backed indexers and deletes configuration without rewriting history", async () => {
    const invalid = await api("POST", "/indexers", {
      name: "Definition without id",
      protocol: "definition",
      url: "https://definition.example/api",
    });
    expect(invalid.statusCode).toBe(400);

    const created = await api("POST", "/indexers", {
      name: "Disposable RSS",
      protocol: "rss",
      url: "https://rss.example/feed",
    });
    const { id } = created.json() as { id: string };
    const beforeHistory = await ctx.handle.db.selectFrom("search_attempts").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();

    const removed = await api("DELETE", `/indexers/${id}`);
    expect(removed.statusCode).toBe(200);
    expect(await ctx.handle.db.selectFrom("indexers").select("id").where("id", "=", id).executeTakeFirst()).toBeUndefined();
    const afterHistory = await ctx.handle.db.selectFrom("search_attempts").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
    expect(Number(afterHistory.n)).toBe(Number(beforeHistory.n));
    expect((await api("DELETE", `/indexers/${id}`)).statusCode).toBe(404);
  });

  it("requires an explicit risk acknowledgement before FlareSolverr can be configured", async () => {
    const base = { name: "Cloudflare tracker", protocol: "torznab", url: "https://tracker.example/api" };
    const unacknowledged = await api("POST", "/indexers", { ...base, proxy: { kind: "flaresolverr", url: "http://solver.lan:8191" } });
    expect(unacknowledged.statusCode).toBe(400);
    expect(unacknowledged.json()).toMatchObject({ code: "VALIDATION_FAILED", message: expect.stringContaining("acknowledgeRisk") });
    expect((await api("POST", "/indexers", {
      ...base, proxy: { kind: "flaresolverr", url: "ftp://solver.lan:8191", acknowledgeRisk: true },
    })).statusCode).toBe(400);
    expect((await api("POST", "/indexers", {
      ...base, proxy: { kind: "flaresolverr", url: "http://user:pw@solver.lan:8191", acknowledgeRisk: true },
    })).statusCode).toBe(400);
    expect(await ctx.handle.db.selectFrom("indexers").select("id").execute()).toHaveLength(0);

    const created = await api("POST", "/indexers", {
      ...base, proxy: { kind: "flaresolverr", url: "http://solver.lan:8191", acknowledgeRisk: true },
    });
    expect(created.statusCode).toBe(200);
    const { id } = created.json() as { id: string };
    const proxyOf = async () => ((await api("GET", "/indexers")).json() as {
      indexers: { id: string; proxy: unknown }[];
    }).indexers.find((row) => row.id === id)?.proxy;
    expect(await proxyOf()).toEqual({ kind: "flaresolverr", url: "http://solver.lan:8191", acknowledgeRisk: true });

    const update = await api("PUT", `/indexers/${id}`, { proxy: { kind: "flaresolverr", url: "http://solver.lan:8191" } });
    expect(update.statusCode).toBe(400);
    expect(await proxyOf()).toEqual({ kind: "flaresolverr", url: "http://solver.lan:8191", acknowledgeRisk: true });
    expect((await api("PUT", `/indexers/${id}`, { name: "Renamed" })).statusCode).toBe(200);
    expect(await proxyOf()).toEqual({ kind: "flaresolverr", url: "http://solver.lan:8191", acknowledgeRisk: true });
    expect((await api("PUT", `/indexers/${id}`, { proxy: null })).statusCode).toBe(200);
    expect(await proxyOf()).toEqual({ kind: "none" });
    expect((await ctx.handle.db.selectFrom("indexers").select("proxy").where("id", "=", id).executeTakeFirstOrThrow()).proxy).toBeNull();
  });

  it("delegates only acknowledged FlareSolverr indexers through the solver", async () => {
    const seen: string[] = [];
    const solver = http.createServer((req, res) => {
      let data = "";
      req.on("data", (chunk: Buffer) => (data += chunk.toString()));
      req.on("end", () => {
        const body = JSON.parse(data) as { url: string };
        seen.push(body.url);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          status: "ok",
          solution: {
            url: body.url, status: 200, headers: {},
            response: `<caps><searching><search available="yes" supportedParams="q"/></searching><categories><category id="2000" name="Movies"/></categories></caps>`,
          },
        }));
      });
    });
    await new Promise<void>((resolve) => solver.listen(0, "127.0.0.1", resolve));
    try {
      const solverUrl = `http://127.0.0.1:${(solver.address() as AddressInfo).port}`;
      const services = createIndexerServices(ctx.handle.db, {
        allowPrivateHosts: ["127.0.0.1"],
        flareSolverrLookup: async () => [{ address: "93.184.216.34" }],
      });
      const row = {
        id: "flaresolverr-test", name: "Cloudflare", protocol: "torznab" as const, enabled: 1, priority: 0,
        url: "https://tracker.example/api", api_key: null, categories: "[]", definition_id: null, settings: "{}",
        request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null,
        minimum_seeders: null, seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null,
        proxy: JSON.stringify({ kind: "flaresolverr", url: solverUrl }),
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      await expect((await services.clientFor(row)).fetchCapabilities()).rejects.toThrow(/requests are disabled/);
      expect(seen).toHaveLength(0);
      services.invalidate?.(row.id);
      const acknowledged = await services.clientFor({
        ...row, proxy: JSON.stringify({ kind: "flaresolverr", url: solverUrl, acknowledgeRisk: true }),
      });
      await acknowledged.fetchCapabilities();
      expect(seen).toHaveLength(1);
      expect(new URL(seen[0]!).host).toBe("tracker.example");
    } finally {
      await new Promise<void>((resolve) => solver.close(() => resolve()));
    }
  });

  it("invalidates prepared clients after configuration changes", async () => {
    const services = createIndexerServices(ctx.handle.db, { allowPrivateHosts: [] });
    const row = {
      id: "cache-test",
      name: "Cache test",
      protocol: "torznab" as const,
      enabled: 1,
      priority: 0,
      url: "https://example.invalid/api",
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
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const first = await services.clientFor(row);
    const cached = await services.clientFor(row);
    expect(cached).toBe(first);
    services.invalidate?.(row.id);
    const refreshed = await services.clientFor({ ...row, url: "https://changed.invalid/api" });
    expect(refreshed).not.toBe(first);
  });
});
