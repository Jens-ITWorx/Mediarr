import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

function startMockSlskd(version: () => unknown): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    if (req.url === "/api/v0/application") {
      expect(req.headers["x-api-key"]).toBe("slskd-secret");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: version() }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

describe("slskd Integration Center contract", () => {
  let ctx: TestDbContext;
  let runtime: Runtime;
  let app: FastifyInstance;
  let mock: Server;
  let cookie: string;
  let tmp: string;
  let slskdUrl: string;
  let applicationVersion: unknown;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-integration-slskd-"));
    ctx = await createSqliteTestDb();
    applicationVersion = "0.26.1";
    const started = await startMockSlskd(() => applicationVersion);
    mock = started.server;
    slskdUrl = started.url;
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
    });
    runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(tmp, "no-dist"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const observe = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: false },
    });
    expect(observe.statusCode).toBe(200);
  });

  afterEach(async () => {
    await runtime.stop();
    await app.close();
    await new Promise<void>((resolve, reject) =>
      mock.close((error) => (error ? reject(error) : resolve()))
    );
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each([
    { shape: "legacy text", wire: "0.26.1", version: "0.26.1" },
    {
      shape: "upstream machine-version object",
      wire: { current: "0.26.2.0", full: "0.26.2.0 (upstream banner)", isCanary: false },
      version: "0.26.2.0",
    },
  ])("tests and inspects $shape without exposing the API key", async ({ wire, version }) => {
    applicationVersion = wire;
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/integrations",
      headers: { cookie },
      payload: {
        kind: "slskd",
        name: "Music Soulseek",
        enabled: true,
        settings: {
          url: slskdUrl,
          apiKey: "slskd-secret",
          pathMappings: [{ remotePrefix: "/downloads", localPrefix: "/mnt/slskd" }],
        },
      },
    });
    expect(create.statusCode).toBe(201);
    const id = create.json().id as string;

    const listing = await app.inject({
      method: "GET",
      url: "/api/v1/integrations",
      headers: { cookie },
    });
    expect(listing.statusCode).toBe(200);
    const listed = (
      listing.json() as { integrations: { id: string; settings: Record<string, unknown> }[] }
    ).integrations.find((row) => row.id === id)!;
    expect(JSON.stringify(listed.settings)).not.toContain("slskd-secret");

    const test = await app.inject({
      method: "POST",
      url: `/api/v1/integrations/${id}/test`,
      headers: { cookie },
    });
    expect(test.statusCode).toBe(200);
    expect(test.json()).toMatchObject({ ok: true, version });

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/integrations/${id}/detail`,
      headers: { cookie },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual({
      capabilities: {
        reachable: true,
        version,
        supportsSearch: true,
        supportsDownloads: true,
        supportsTransferProgress: true,
        supportsCancel: true,
      },
    });

    const health = await ctx.handle.db
      .selectFrom("integrations")
      .select(["last_health", "last_health_at"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(health.last_health_at).not.toBeNull();
    expect(health.last_health).toContain(version);
    expect(health.last_health).not.toContain("slskd-secret");
  });
});
