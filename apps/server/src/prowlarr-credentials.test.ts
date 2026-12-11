import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { openColumn, sealColumn } from "./services/secret-fields.js";

it("revalidates all 46 feed identities and samples each protocol in Observe and changes only reviewed secret columns", async () => {
  const oldSecret = "disposable-old-key";
  const currentSecret = "disposable-new-key";
  const feedIds = Array.from({ length: 46 }, (_, index) => index + 1);
  let capDenied: number | null = null;
  let capMalformed: number | null = null;
  const capRateLimited = new Set<number>();
  let caps: number[] = [];
  let nativeProtocolChanged = false;
  const upstream = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    const feed = /^\/prowlarr\/(\d+)\/api$/.exec(url.pathname);
    if (feed) {
      const id = Number(feed[1]);
      caps.push(id);
      if (capRateLimited.has(id)) {
        res.writeHead(429);
        res.end();
        return;
      }
      const allowed = url.searchParams.get("apikey") === currentSecret && id !== capDenied;
      res.writeHead(allowed ? 200 : 401, { "content-type": "text/xml" });
      if (!allowed) res.end("<error code=\"100\"/>");
      else if (id === capMalformed) res.end("<rss />");
      else res.end('<caps><searching><search available="yes" /></searching></caps>');
      return;
    }
    if (req.headers["x-api-key"] !== currentSecret) {
      res.writeHead(401);
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/prowlarr/api/v1/indexer") {
      res.end(JSON.stringify(feedIds.map((id) => ({ id, protocol: id === 46 && !nativeProtocolChanged ? "usenet" : "torrent" }))));
    } else {
      res.end(JSON.stringify(url.pathname.endsWith("/system/status") ? { version: "fixture" } : []));
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
  const url = origin + "/prowlarr";
  const ctx = await createSqliteTestDb();
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-prowlarr-test-"));
  const db = ctx.handle.db;
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: dir, MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
  const runtime = createRuntime(db, { dataDir: dir, masterKey: config.secretKey.reveal() });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "none") });
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-correct-horse-battery" } });
    const headers = { cookie: "mediarr_session=" + setup.cookies.find((item) => item.name === "mediarr_session")!.value };
    await runtime.mode.setObserve(true);
    const old = sealColumn(oldSecret, runtime.secretBox);
    const base = {
      protocol: "torznab" as const, enabled: 1, priority: 18, api_key: old, categories: "[2000]",
      definition_id: null, settings: '{"provider":"fixture"}', request_delay_ms: 340, rate_limit_per_hour: null,
      query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: 1, seed_ratio: null,
      seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null,
      created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
    };
    await db.insertInto("indexers").values([
      ...feedIds.map((id) => ({ ...base, id: "feed-" + id, name: "Feed " + id, url: url + "/" + id + "/api", protocol: id === 46 ? "newznab" as const : base.protocol })),
      { ...base, id: "disabled", name: "Disabled feed", enabled: 0, url: url + "/47/api" },
      { ...base, id: "other-scheme", name: "Other scheme", url: url.replace(/^http:/, "https:") + "/1/api" },
      { ...base, id: "other-base", name: "Other base", url: origin + "/anything/1/api" },
    ]).execute();
    const allRows = () => db.selectFrom("indexers").selectAll().orderBy("id").execute();
    const original = await allRows();
    const request = (action: "preview" | "apply", extra: Record<string, unknown> = {}, authenticated = true) =>
      app.inject({ method: "POST", url: "/api/v1/migration/prowlarr/credentials/" + action,
        ...(authenticated ? { headers } : {}), payload: { url, apiKey: currentSecret, ...extra } });
    expect((await request("preview", {}, false)).statusCode).toBe(401);
    const initial = await request("preview");
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json()).toMatchObject({ matched: 46, changed: 46, revision: expect.any(String) });
    expect(initial.body).not.toContain(currentSecret);
    const { revision } = initial.json();

    expect((await request("apply", { revision, apiKey: "other-key" })).statusCode).toBe(409);
    nativeProtocolChanged = true;
    expect((await request("apply", { revision })).statusCode).toBe(409);
    expect(caps).toEqual([]);
    nativeProtocolChanged = false;
    capDenied = 46;
    const refused = await request("apply", { revision });
    expect(refused.statusCode).toBe(409);
    expect(refused.body).not.toContain(currentSecret);
    expect(caps).toEqual([1, 46]);
    expect(await allRows()).toEqual(original);

    capDenied = null;
    capMalformed = 46;
    expect((await request("apply", { revision })).statusCode).toBe(409);
    expect(await allRows()).toEqual(original);

    capMalformed = null;
    for (const id of [1, 2, 46]) capRateLimited.add(id);
    expect((await request("apply", { revision })).statusCode).toBe(409);
    expect(await allRows()).toEqual(original);

    capRateLimited.delete(2);
    caps = [];
    const result = await request("apply", { revision });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({ changed: 46, verified: 46, capsVerifiedProtocols: ["torznab"], rateLimitedProtocols: ["newznab"], restorePointId: expect.any(String) });
    expect(result.body).not.toContain(currentSecret);
    expect(caps).toEqual([1, 2, 46]);
    const restore = await db.selectFrom("config_docs").select(["kind", "content"])
      .where("id", "=", result.json().restorePointId).executeTakeFirstOrThrow();
    expect(restore.kind).toBe("configuration-restore-point-sealed");
    expect(restore.content).not.toContain(currentSecret);
    expect(restore.content).not.toContain(oldSecret);
    for (const [index, row] of (await allRows()).entries()) {
      const originalRow = original[index]!;
      if (!row.id.startsWith("feed-")) expect(row).toEqual(originalRow);
      else {
        expect(row.api_key).not.toBe(currentSecret);
        expect(openColumn(row.api_key, runtime.secretBox)).toBe(currentSecret);
        expect({ ...row, api_key: originalRow.api_key, updated_at: originalRow.updated_at }).toEqual(originalRow);
      }
    }
    expect((await request("apply", { revision })).statusCode).toBe(409);
    expect((await request("preview")).json()).toMatchObject({ matched: 46, changed: 0 });
    for (const table of ["grabs", "import_plans", "outbox", "file_operations"] as const)
      expect(await db.selectFrom(table).select("id").limit(1).execute()).toEqual([]);
    expect((await runtime.mode.observeStatus()).observe).toBe(true);
  } finally {
    await app.close();
    await runtime.stop();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}, 60_000);
