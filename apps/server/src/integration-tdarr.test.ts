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

describe("authenticated Tdarr Integration Center", () => {
  let ctx: TestDbContext;
  let runtime: Runtime;
  let app: FastifyInstance;
  let server: Server;
  let cookie: string;
  let root: string;
  let url: string;
  const key = "disposable-tdarr-contract-key";

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "mediarr-tdarr-contract-"));
    ctx = await createSqliteTestDb();
    server = createServer((req, res) => {
      req.resume();
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/v2/status") return res.end('{"status":"good"}');
      if (req.headers["x-api-key"] !== key) {
        res.statusCode = 401;
        return res.end("{}");
      }
      if (req.url === "/api/v2/get-nodes") {
        return res.end(JSON.stringify({ cpu: { nodeName: "fixture", workers: {} } }));
      }
      return res.end(JSON.stringify({ tdarrVersion: "3.04.00" }));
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
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(root, "no-dist"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: false },
        })
      ).statusCode
    ).toBe(200);
  });

  afterEach(async () => {
    await runtime.stop();
    await app.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
    await ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  async function create(apiKey?: string) {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/integrations",
      headers: { cookie },
      payload: {
        kind: "tdarr",
        name: "Private CPU Tdarr",
        enabled: true,
        settings: { url, ...(apiKey ? { apiKey } : {}) },
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json().id as string;
  }

  it("decrypts the stored key only for the adapter and preserves a masked credential edit", async () => {
    const id = await create(key);
    const row = await ctx.handle.db
      .selectFrom("integrations")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.settings).not.toContain(key);
    expect(row.settings).toContain("enc:v1:");
    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/integrations",
      headers: { cookie },
    });
    expect(listed.body).not.toContain(key);
    expect(
      listed.json().integrations.find((item: { id: string }) => item.id === id).settings.apiKey
    ).toBe("•••");
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/integrations/${id}`,
          headers: { cookie },
          payload: { name: "Renamed", settings: { url, apiKey: "•••" } },
        })
      ).statusCode
    ).toBe(200);
    const tested = await app.inject({
      method: "POST",
      url: `/api/v1/integrations/${id}/test`,
      headers: { cookie },
    });
    expect(tested.statusCode).toBe(200);
    expect(tested.json()).toMatchObject({
      ok: true,
      version: "3.04.00",
      status: { state: "healthy", auth: "ok" },
    });
    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/integrations/${id}/detail`,
      headers: { cookie },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual({ nodes: [{ id: "cpu", name: "fixture", workers: 0 }] });
    const health = await ctx.handle.db
      .selectFrom("integrations")
      .select("last_health")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(tested.body + detail.body + health.last_health).not.toContain(key);
  });

  it.each([undefined, "wrong-fixture-key"])(
    "does not mistake public status for authenticated access (%s)",
    async (apiKey) => {
      const id = await create(apiKey);
      const tested = await app.inject({
        method: "POST",
        url: `/api/v1/integrations/${id}/test`,
        headers: { cookie },
      });
      expect(tested.statusCode).toBe(200);
      expect(tested.json().ok).toBe(false);
      expect(tested.body).not.toContain("wrong-fixture-key");
      const listing = await app.inject({
        method: "GET",
        url: "/api/v1/integrations",
        headers: { cookie },
      });
      expect(
        listing.json().integrations.find((item: { id: string }) => item.id === id).status
      ).toMatchObject({
        state: "auth-failed",
        auth: "rejected",
      });
    }
  );

  it("does not expose arbitrary stored text through the authentication status enum", async () => {
    const id = await create(key);
    await ctx.handle.db
      .updateTable("integrations")
      .set({
        last_health: JSON.stringify({
          ok: false,
          checkedAt: new Date().toISOString(),
          auth: "stored-secret-value",
        }),
      })
      .where("id", "=", id)
      .execute();
    const listing = await app.inject({
      method: "GET",
      url: "/api/v1/integrations",
      headers: { cookie },
    });
    expect(listing.body).not.toContain("stored-secret-value");
    expect(
      listing.json().integrations.find((item: { id: string }) => item.id === id).status.auth
    ).toBe("unknown");
  });
});
