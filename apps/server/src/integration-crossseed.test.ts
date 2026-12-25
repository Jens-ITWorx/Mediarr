import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { capabilityTable, type DownloadClientAdapter } from "@mediarr/download-clients";
import { buildApp } from "./app.js";
import { completedTorrentOf } from "./services/crossSeed.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Externe diensten row "cross-seed • optioneel": after a torrent Mediarr grabbed is imported, the
 * optional cross-seed daemon is asked (POST /api/webhook, infoHash form field, X-Api-Key) to search
 * for cross-seeds of it; the outcome is recorded on the connection and the call stays effect-gated.
 */
describe("cross-seed integration", () => {
  let ctx: TestDbContext;
  let runtime: Runtime;
  let app: FastifyInstance;
  let server: Server;
  let cookie: string;
  let root: string;
  let url: string;
  let status: number;
  const key = "disposable-crossseed-contract-key";
  const hash = "0123456789abcdef0123456789abcdef01234567";
  let webhooks: { key: string | undefined; contentType: string | undefined; body: string }[];

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "mediarr-crossseed-"));
    ctx = await createSqliteTestDb();
    webhooks = [];
    status = 204;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (part) => (body += String(part)));
      req.on("end", () => {
        if (req.url === "/api/ping") return res.writeHead(200).end("OK");
        if (req.url === "/api/webhook" && req.method === "POST") {
          webhooks.push({ key: req.headers["x-api-key"] as string | undefined, contentType: req.headers["content-type"], body });
          if (req.headers["x-api-key"] !== key) return res.writeHead(401).end("Unauthorized");
          return res.writeHead(status).end();
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const config = loadConfig({
      MEDIARR_ENV: "test", MEDIARR_DATA_DIR: root, MEDIARR_LOG_LEVEL: "error", MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
    });
    runtime = createRuntime(ctx.handle.db, {
      pollMs: 25, dataDir: root, appConfig: config, masterKey: "disposable-fixture-master-key-with-32-characters",
    });
    app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(root, "no-dist") });
    await app.ready();
    const setup = await app.inject({
      method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    await observe(false);
  });

  afterEach(async () => {
    await runtime.stop();
    await app.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  async function observe(enabled: boolean) {
    expect((await app.inject({ method: "PUT", url: "/api/v1/operations/observe", headers: { cookie }, payload: { enabled } })).statusCode).toBe(200);
  }

  async function create(apiKey: string) {
    const response = await app.inject({
      method: "POST", url: "/api/v1/integrations", headers: { cookie },
      payload: { kind: "cross-seed", name: `cross-seed ${randomUUID()}`, enabled: true, settings: { url, apiKey } },
    });
    expect(response.statusCode).toBe(201);
    return response.json().id as string;
  }

  async function deliver(integrationId: string) {
    const id = await runtime.outbox.enqueue("crossseed.notify", { integrationId, infoHash: hash.toUpperCase() }, { maxAttempts: 1 });
    await runtime.outbox.dispatchOnce();
    return (await runtime.outbox.get(id))!;
  }

  it("seals the key, tests reachability and notifies cross-seed with the infohash after import", async () => {
    const id = await create(key);
    const row = await ctx.handle.db.selectFrom("integrations").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(row.settings).not.toContain(key);
    const tested = await app.inject({ method: "POST", url: `/api/v1/integrations/${id}/test`, headers: { cookie } });
    expect(tested.statusCode).toBe(200);
    expect(tested.json()).toMatchObject({ ok: true });
    expect(tested.body).not.toContain(key);

    expect((await deliver(id)).status).toBe("delivered");
    expect(webhooks).toEqual([{ key, contentType: "application/x-www-form-urlencoded", body: `infoHash=${hash}` }]);
    const detail = await app.inject({ method: "GET", url: `/api/v1/integrations/${id}/detail`, headers: { cookie } });
    expect(detail.json()).toMatchObject({ notifications: [{ outcome: "queued", infoHash: hash }] });
    expect(detail.body).not.toContain(key);
  });

  it("records a refusal visibly: a 4xx is a final 'rejected', a wrong key fails the delivery", async () => {
    const id = await create(key);
    status = 400;
    expect((await deliver(id)).status).toBe("delivered");
    const wrong = await create("wrong-fixture-key");
    expect((await deliver(wrong)).status).toBe("dead");
    const outcomes = await ctx.handle.db.selectFrom("events").select(["resource_ref", "payload"])
      .where("type", "=", "crossseed.notified").execute();
    expect(outcomes.map((event) => [event.resource_ref, JSON.parse(event.payload).outcome])).toEqual(
      expect.arrayContaining([[`integration:${id}`, "rejected"], [`integration:${wrong}`, "unauthorized"]])
    );
  });

  it("withholds the notification while Observe (deny-all) is on", async () => {
    const id = await create(key);
    await observe(true);
    expect((await deliver(id)).status).toBe("pending");
    expect(webhooks).toEqual([]);
  });

  it("plans cross-seed only for torrents in a real seeding client", async () => {
    const db = ctx.handle.db;
    const adapters: Record<string, DownloadClientAdapter> = {
      qbittorrent: { kind: "qbittorrent", capabilities: capabilityTable("torrent", { supportsSeedingState: true }) } as DownloadClientAdapter,
      realdebrid: { kind: "realdebrid", capabilities: capabilityTable("torrent", { supportsSeedingState: false }) } as DownloadClientAdapter,
      sabnzbd: { kind: "sabnzbd", capabilities: capabilityTable("usenet") } as DownloadClientAdapter,
    };
    const registry = { get: (kind: string) => { const a = adapters[kind]; if (!a) throw new Error("none"); return a; } };
    const grab = async (kind: string, externalId: string | null) => {
      const clientId = randomUUID(), grabId = randomUUID(), at = nowIso();
      await db.insertInto("download_clients").values({
        id: clientId, name: clientId, kind, enabled: 1, priority: 0, host: "fixture.invalid", port: 1, use_ssl: 0,
        url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: at, updated_at: at,
      }).execute();
      await db.insertInto("grabs").values({
        id: grabId, actor_user_id: null, release_title: "Synthetic", resource_ref: null, indexer_id: null,
        download_client_id: clientId, external_client_job_id: externalId, status: "imported", grabbed_at: at,
        completed_at: at, import_plan_id: null, correlation_id: grabId, stall_strikes: null, last_progress: 1,
        last_progress_at: at, failure_reason: null, output_path: null, representation_slot: null,
        representation_slot_id: null, representation_slot_key: null, idempotency_key: null,
      }).execute();
      return grabId;
    };
    expect(await completedTorrentOf(db, registry, await grab("qbittorrent", hash.toUpperCase()))).toEqual({ infoHash: hash });
    expect(await completedTorrentOf(db, registry, await grab("realdebrid", hash))).toBeNull();
    expect(await completedTorrentOf(db, registry, await grab("sabnzbd", "SABnzbd_nzo_1"))).toBeNull();
    expect(await completedTorrentOf(db, registry, await grab("qbittorrent", null))).toBeNull();
  });
});
