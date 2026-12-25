import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { scanExistingGames } from "./services/existing-games.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

describe("optional RomM handoff in the Integration Center", () => {
  let ctx: TestDbContext;
  let runtime: Runtime;
  let app: FastifyInstance;
  let server: Server;
  let cookie: string;
  let root: string;
  let url: string;
  let scans: unknown[];
  const token = "rmm_disposable_romm_contract_token";

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "mediarr-romm-contract-"));
    scans = [];
    ctx = await createSqliteTestDb();
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (part) => (body += String(part)));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/api/heartbeat") return res.end('{"SYSTEM":{"VERSION":"4.4.0"}}');
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.statusCode = 403;
          return res.end("{}");
        }
        if (req.url === "/api/platforms")
          return res.end(JSON.stringify([{ id: 4, fs_slug: "gba", slug: "gba", name: "Game Boy Advance" }]));
        if (req.url === "/api/tasks/scan" && req.method === "POST") {
          scans.push(JSON.parse(body));
          res.statusCode = 202;
          return res.end('{"task_id":"romm-task-1","status":"queued"}');
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: root,
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
    });
    runtime = createRuntime(ctx.handle.db, {
      pollMs: 25,
      dataDir: root,
      appConfig: config,
      masterKey: "disposable-fixture-master-key-with-32-characters",
    });
    app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(root, "no-dist") });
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
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  const observe = async (enabled: boolean) =>
    expect(
      (await app.inject({ method: "PUT", url: "/api/v1/operations/observe", headers: { cookie }, payload: { enabled } })).statusCode
    ).toBe(200);

  it("keeps the token sealed, tests it, and hands registered platforms to RomM with a visible answer", async () => {
    await observe(false);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/integrations",
      headers: { cookie },
      payload: { kind: "romm", name: "Living room RomM", enabled: true, settings: { url, apiKey: token } },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const stored = await ctx.handle.db.selectFrom("integrations").select("settings").where("id", "=", id).executeTakeFirstOrThrow();
    expect(stored.settings).not.toContain(token);

    const tested = await app.inject({ method: "POST", url: `/api/v1/integrations/${id}/test`, headers: { cookie } });
    expect(tested.json()).toMatchObject({ ok: true, version: "4.4.0" });
    expect(tested.body).not.toContain(token);

    const none = await app.inject({ method: "POST", url: `/api/v1/integrations/${id}/romm/handoff`, headers: { cookie } });
    expect(none.statusCode).toBe(400);

    // a games scan registers ROMs in two platform folders; RomM knows only one of them
    const games = path.join(root, "Games");
    for (const file of ["roms/gba/Golden Sun (Europe).gba", "roms/nes/Zelda (USA).nes"]) {
      mkdirSync(path.dirname(path.join(games, file)), { recursive: true });
      writeFileSync(path.join(games, file), "fixture rom");
    }
    const seen: string[] = [];
    await scanExistingGames(
      ctx.handle.db,
      { id: "library:rom", domain: "rom", kind: "library", writable: false, path: games },
      { mode: "apply", onNewRomEdition: (platform) => seen.push(platform) }
    );
    expect(seen.sort()).toEqual(["GBA", "NES"]);

    await observe(true);
    const refused = await app.inject({ method: "POST", url: `/api/v1/integrations/${id}/romm/handoff`, headers: { cookie } });
    expect(refused.statusCode).not.toBe(202);
    await observe(false);

    const queued = await app.inject({ method: "POST", url: `/api/v1/integrations/${id}/romm/handoff`, headers: { cookie } });
    expect(queued.statusCode).toBe(202);
    expect(queued.json().platforms).toEqual(["GBA", "NES"]);
    await runtime.start();
    const deadline = Date.now() + 20_000;
    let handoff: Record<string, unknown> | null = null;
    while (!handoff && Date.now() < deadline) {
      const listed = await app.inject({ method: "GET", url: "/api/v1/integrations", headers: { cookie } });
      handoff = listed.json().integrations.find((item: { id: string }) => item.id === id).lastHandoff ?? null;
      if (!handoff) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(handoff).toMatchObject({ state: "started", platforms: ["gba"], unmatched: ["NES"], taskId: "romm-task-1" });
    expect(scans).toEqual([{ platforms: [4] }]);
  }, 60_000);
});
