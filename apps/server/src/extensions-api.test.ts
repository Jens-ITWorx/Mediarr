import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { EXTENSION_KINDS } from "@mediarr/extensions";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-extensions-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await app.close();
  await runtime.stop();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("extension catalog API", { timeout: 120_000 }, () => {
  it("exposes every SDK kind through reviewed statically linked manifests", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/extensions",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      executionModel: string;
      extensions: {
        id: string;
        kinds: string[];
        secretKeys?: string[];
        status: { state: string };
      }[];
    }>();
    expect(body.executionModel).toBe("statically-linked");
    const advertised = new Set(body.extensions.flatMap((extension) => extension.kinds));
    expect([...EXTENSION_KINDS].filter((kind) => !advertised.has(kind))).toEqual([]);
    expect(body.extensions.every((extension) => extension.status.state === "healthy")).toBe(true);
    expect(body.extensions.some((extension) => extension.id === "mediarr.download.deluge")).toBe(
      true
    );
    expect(
      body.extensions.some(
        (extension) =>
          extension.id === "mediarr.metadata.tmdb" && extension.secretKeys?.includes("TMDB_API_KEY")
      )
    ).toBe(true);
    expect(JSON.stringify(body)).not.toContain("api_key=");
  });

  it("requires authentication and offers no executable module locator", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/extensions" })).statusCode).toBe(401);
    const body = (
      await app.inject({ method: "GET", url: "/api/v1/extensions", headers: { cookie } })
    ).json();
    expect(JSON.stringify(body)).not.toMatch(/modulePath|entrypoint|command|scriptUrl/);
  });

  it("switches a disableable extension and refuses a core seam", async () => {
    const put = (id: string, enabled: boolean) =>
      app.inject({
        method: "PUT",
        url: `/api/v1/extensions/${id}/enabled`,
        headers: { cookie },
        payload: { enabled },
      });
    expect((await put("mediarr.notifications", false)).statusCode).toBe(200);
    expect((await put("mediarr.indexers", false)).statusCode).toBe(400);
    const body = (
      await app.inject({ method: "GET", url: "/api/v1/extensions", headers: { cookie } })
    ).json<{ extensions: { id: string; enabled: boolean; disableEffect: string | null }[] }>();
    const notifications = body.extensions.find((e) => e.id === "mediarr.notifications")!;
    expect(notifications.enabled).toBe(false);
    expect(notifications.disableEffect).toMatch(/not delivered/);
    expect(body.extensions.find((e) => e.id === "mediarr.indexers")?.disableEffect).toBeNull();
    expect((await put("mediarr.notifications", true)).statusCode).toBe(200);
  });

  it("lists the acquisition sources and which can acquire a resource (TODO 198)", async () => {
    const all = (
      await app.inject({ method: "GET", url: "/api/v1/extensions/acquisition-sources", headers: { cookie } })
    ).json<{ sources: { key: string; available: boolean }[] }>();
    expect(all.sources.map((s) => s.key)).toEqual(["indexers", "soulseek", "yt-dlp", "direct-media"]);
    const album = (
      await app.inject({
        method: "GET",
        url: "/api/v1/extensions/acquisition-sources?resourceRef=album:x",
        headers: { cookie },
      })
    ).json<{ sources: { key: string; available: boolean }[] }>();
    expect(album.sources.map((s) => [s.key, s.available])).toEqual([
      ["indexers", false],
      ["soulseek", false],
    ]);
  });
});
