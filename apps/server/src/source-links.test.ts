import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { ComicRepository } from "@mediarr/comics";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import * as localSourceLinks from "./services/localSourceLinks.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Owner decision 2026-12-16: a kept source link repeats the reviewed import of an opted-in donor
 * (here a fake Mylar) through the scheduled `migration.source-sync` job, with its key sealed.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let donor: Server;
let donorUrl: string;
let donorKey = "mylar-key";
const donorSeries = [{ id: "6306", name: "100 Bullets", status: "Active", publisher: "DC Comics", year: "1999", totalIssues: 1 }];

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-source-links-"));
  donor = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("content-type", "application/json");
    if (url.searchParams.get("apikey") !== donorKey)
      return res.end(JSON.stringify({ success: false, error: { message: "Incorrect API key" } }));
    switch (url.searchParams.get("cmd")) {
      case "getVersion":
        return res.end(JSON.stringify({ success: true, data: { version: "v0.8.2" } }));
      case "getIndex":
        return res.end(JSON.stringify({ success: true, data: donorSeries }));
      case "getComic":
        return res.end(JSON.stringify({
          success: true,
          data: { comic: [], issues: [{ id: `${url.searchParams.get("id")}01`, number: "1", status: "Wanted" }], annuals: [] },
        }));
      default:
        return res.end(JSON.stringify({ success: false, error: { message: "unknown" } }));
    }
  });
  await new Promise<void>((r) => donor.listen(0, "127.0.0.1", r));
  const addr = donor.address();
  donorUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
    MEDIARR_SECRET_KEY: "test-master-key-with-at-least-32-characters!",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25, dataDir: tmp, appConfig: config, masterKey: config.secretKey.reveal(),
  });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await ensureDefaultPolicies(dbCtx.handle.db);
}, 60_000);

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((r) => donor.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

async function waitForJob(id: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const row = await dbCtx.handle.db.selectFrom("jobs").select(["status", "result", "error"])
      .where("id", "=", id).executeTakeFirstOrThrow();
    if (row.status === "succeeded" || row.status === "failed") return row;
    if (Date.now() > deadline) throw new Error(`job ${id} still ${row.status}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function sync(linkId: string) {
  const res = await app.inject({
    method: "POST", url: "/api/v1/migration/source-links/sync", headers: { cookie }, payload: { linkId },
  });
  expect(res.statusCode, res.body).toBe(200);
  const job = await waitForJob(res.json().jobId as string);
  expect(job.status, String(job.error)).toBe("succeeded");
  return JSON.parse(String(job.result)) as { links: { status: string; detail: string; created?: number }[] };
}

describe("kept source links", () => {
  let linkId: string;

  it("refuses to keep an app whose settings were never applied", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/v1/migration/source-links", headers: { cookie },
      payload: { app: "mylar", url: donorUrl, apiKey: donorKey },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().details).toMatchObject({ reason: "SOURCE_NOT_OPTED_IN" });
  });

  it("keeps a Prowlarr whose feeds Mediarr already relays, and refuses one it does not", async () => {
    const keep = () => app.inject({
      method: "POST", url: "/api/v1/migration/source-links", headers: { cookie },
      payload: { app: "prowlarr", url: donorUrl, apiKey: donorKey },
    });
    expect((await keep()).statusCode).toBe(409);
    const at = new Date().toISOString();
    await dbCtx.handle.db.insertInto("indexers").values({
      id: "relayed-prowlarr-feed", name: "Relayed", protocol: "torznab", enabled: 1, priority: 0,
      url: `${donorUrl}/7/api`, api_key: null, categories: "[]", definition_id: null, settings: "{}",
      request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null,
      minimum_seeders: null, seed_ratio: null, seed_time_minutes: null,
      pack_seed_time_minutes: null, proxy: null, created_at: at, updated_at: at,
    }).execute();
    try {
      const res = await keep();
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain(donorKey);
      await dbCtx.handle.db.deleteFrom("source_links").where("app", "=", "prowlarr").execute();
    } finally {
      await dbCtx.handle.db.deleteFrom("indexers").where("id", "=", "relayed-prowlarr-feed").execute();
    }
  });

  it("keeps an applied app with a sealed, never-returned key", async () => {
    await runtime.mode.setObserve(false);
    const preview = await app.inject({
      method: "POST", url: "/api/v1/migration/arr/preview", headers: { cookie },
      payload: { app: "mylar", url: donorUrl, apiKey: donorKey },
    });
    const applied = await app.inject({
      method: "POST", url: "/api/v1/migration/arr/apply", headers: { cookie },
      payload: { reportId: preview.json().reportId, apiKey: donorKey },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json().result).toMatchObject({ created: 1, failed: [] });

    const kept = await app.inject({
      method: "POST", url: "/api/v1/migration/source-links", headers: { cookie },
      payload: { app: "mylar", url: `${donorUrl}/`, apiKey: donorKey },
    });
    expect(kept.statusCode, kept.body).toBe(200);
    expect(kept.body).not.toContain(donorKey);
    linkId = kept.json().link.id;
    expect(kept.json().link).toMatchObject({ app: "mylar", location: donorUrl, enabled: true, lastStatus: null });

    const stored = await dbCtx.handle.db.selectFrom("source_links").select("api_key").executeTakeFirstOrThrow();
    expect(stored.api_key).not.toContain(donorKey);
    expect(stored.api_key.startsWith("enc:v1:")).toBe(true);
    const list = await app.inject({ url: "/api/v1/migration/source-links", headers: { cookie } });
    expect(list.json().links).toHaveLength(1);
    expect(list.body).not.toContain(donorKey);
  });

  it("brings in what was added in the donor and refreshes the apply evidence", async () => {
    const before = await dbCtx.handle.db.selectFrom("migration_reports").select("id")
      .where("source_app", "=", "mylar").where("mode", "=", "apply").execute();
    donorSeries.push({ id: "7001", name: "Saga", status: "Active", publisher: "Image", year: "2012", totalIssues: 1 });
    const result = await sync(linkId);
    expect(result.links).toEqual([expect.objectContaining({ status: "ok", created: 1 })]);
    const names = (await new ComicRepository(dbCtx.handle.db).listSeries()).map((s) => s.title).sort();
    expect(names).toEqual(["100 Bullets", "Saga"]);
    const after = await dbCtx.handle.db.selectFrom("migration_reports").select("id")
      .where("source_app", "=", "mylar").where("mode", "=", "apply").execute();
    expect(after.length).toBe(before.length + 1);

    // Mylar's API has no file paths: the sync registers its files with the comic library scan.
    expect(result.links[0]!.detail).toContain("library scan queued");
    const scans = await dbCtx.handle.db.selectFrom("jobs").select("id")
      .where("type", "=", "comics.library-scan").execute();
    expect(scans.length).toBeGreaterThanOrEqual(1);

    // A second run finds nothing new: it still records evidence, creates nothing and needs no backup.
    const again = await sync(linkId);
    expect(again.links).toEqual([expect.objectContaining({ status: "ok", created: 0 })]);
  });

  it("says once in Attention when the donor refuses the key, and clears it after a good run", async () => {
    donorKey = "rotated-key";
    const failed = await sync(linkId);
    expect(failed.links[0]).toMatchObject({ status: "failed" });
    const incident = () => dbCtx.handle.db.selectFrom("attention_incidents").select(["kind", "state"])
      .where("fingerprint", "=", `source-sync:${linkId}`).executeTakeFirst();
    expect(await incident()).toMatchObject({ kind: "source-sync-failed" });

    const replaced = await app.inject({
      method: "POST", url: "/api/v1/migration/source-links", headers: { cookie },
      payload: { app: "mylar", url: donorUrl, apiKey: donorKey },
    });
    expect(replaced.json().link.id).toBe(linkId);
    expect((await sync(linkId)).links[0]).toMatchObject({ status: "ok" });
    expect((await incident())?.state).not.toBe("open");
  });

  it("pauses, then forgets the link without touching what was imported", async () => {
    const paused = await app.inject({
      method: "PATCH", url: `/api/v1/migration/source-links/${linkId}`, headers: { cookie }, payload: { enabled: false },
    });
    expect(paused.json().link.enabled).toBe(false);
    const all = await app.inject({
      method: "POST", url: "/api/v1/migration/source-links/sync", headers: { cookie }, payload: {},
    });
    const job = await waitForJob(all.json().jobId as string);
    expect(JSON.parse(String(job.result))).toEqual({ links: [] });

    const forgotten = await app.inject({ method: "DELETE", url: `/api/v1/migration/source-links/${linkId}`, headers: { cookie } });
    expect(forgotten.statusCode).toBe(200);
    expect(await dbCtx.handle.db.selectFrom("source_links").selectAll().execute()).toEqual([]);
    expect(await new ComicRepository(dbCtx.handle.db).listSeries()).toHaveLength(2);
  });

  it("keeps keys prepared on the server only for the reviewed revision, never showing them", async () => {
    const prepared = Buffer.from(JSON.stringify({ links: [{ app: "mylar", url: `${donorUrl}/`, apiKey: donorKey }] }));
    const local = localSourceLinks.parseLocalSourceLinks(prepared)!;
    const reader = vi.spyOn(localSourceLinks, "readLocalSourceLinks").mockResolvedValue(local);
    const discard = vi.spyOn(localSourceLinks, "discardLocalSourceLinks").mockResolvedValue();
    try {
      const review = await app.inject({ url: "/api/v1/migration/source-links/local", headers: { cookie } });
      expect(review.statusCode, review.body).toBe(200);
      expect(review.body).not.toContain(donorKey);
      expect(review.json().review).toMatchObject({ links: [{ app: "mylar", location: donorUrl }] });

      const stale = await app.inject({
        method: "POST", url: "/api/v1/migration/source-links/local", headers: { cookie },
        payload: { expectedRevision: "0".repeat(64), confirm: true },
      });
      expect(stale.statusCode).toBe(409);
      expect(discard).not.toHaveBeenCalled();

      const kept = await app.inject({
        method: "POST", url: "/api/v1/migration/source-links/local", headers: { cookie },
        payload: { expectedRevision: review.json().review.revision, confirm: true },
      });
      expect(kept.statusCode, kept.body).toBe(200);
      expect(kept.body).not.toContain(donorKey);
      expect(kept.json().links).toEqual([expect.objectContaining({ app: "mylar", location: donorUrl, enabled: true })]);
      expect(discard).toHaveBeenCalledOnce();
      expect((await sync(kept.json().links[0].id)).links[0]).toMatchObject({ status: "ok" });
    } finally {
      reader.mockRestore();
      discard.mockRestore();
    }
  });

  it("runs a first preview and apply with a key prepared on the server, or a kept one", async () => {
    const run = (path: string, payload: Record<string, unknown>) => app.inject({
      method: "POST", url: `/api/v1/migration/arr/${path}`, headers: { cookie }, payload,
    });
    const preview = () => run("preview", { app: "mylar", url: donorUrl });
    await dbCtx.handle.db.deleteFrom("source_links").execute();
    const missing = await preview();
    expect(missing.statusCode).toBe(400);
    expect(missing.json().details).toMatchObject({ reason: "DONOR_KEY_MISSING" });

    const local = localSourceLinks.parseLocalSourceLinks(Buffer.from(JSON.stringify({
      links: [{ app: "mylar", url: `${donorUrl}/`, apiKey: donorKey }],
    })))!;
    const reader = vi.spyOn(localSourceLinks, "readLocalSourceLinks").mockResolvedValue(local);
    try {
      const prepared = await preview();
      expect(prepared.statusCode, prepared.body).toBe(200);
      const applied = await run("apply", { reportId: prepared.json().reportId });
      expect(applied.statusCode, applied.body).toBe(200);
      expect(prepared.body + applied.body).not.toContain(donorKey);
      // the key is only for the address it was prepared for
      expect((await run("preview", { app: "mylar", url: `${donorUrl}/other` })).statusCode).toBe(400);
    } finally {
      reader.mockRestore();
    }
    const kept = await app.inject({
      method: "POST", url: "/api/v1/migration/source-links", headers: { cookie },
      payload: { app: "mylar", url: donorUrl, apiKey: donorKey },
    });
    expect(kept.statusCode, kept.body).toBe(200);
    expect((await preview()).statusCode).toBe(200);
  });

  it("rejects a prepared file with duplicate or non-HTTP sources", () => {
    const parse = (links: unknown) => localSourceLinks.parseLocalSourceLinks(Buffer.from(JSON.stringify({ links })));
    expect(parse([{ app: "radarr", url: "http://a:7878", apiKey: "k" }, { app: "radarr", url: "http://a:7878/", apiKey: "k" }])).toBeNull();
    expect(parse([{ app: "radarr", url: "file:///etc/passwd", apiKey: "k" }])).toBeNull();
    expect(parse([{ app: "radarr", url: "http://a:7878", apiKey: "k", extra: 1 }])).toBeNull();
  });
});
