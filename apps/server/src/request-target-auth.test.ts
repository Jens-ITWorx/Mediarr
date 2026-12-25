import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { originFormTarget } from "./plugins/requestTarget.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let temp: string;
let port: number;

beforeAll(async () => {
  temp = mkdtempSync(path.join(tmpdir(), "mediarr-request-target-"));
  ctx = await createSqliteTestDb();
  runtime = createRuntime(ctx.handle.db);
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: temp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(temp, "no-web"),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  port = (app.server.address() as { port: number }).port;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(temp, { recursive: true, force: true });
});

/** Sends one raw request line, since HTTP clients and inject() normalize the target first. */
function rawStatus(target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: mediarr.test\r\nConnection: close\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (chunk) => (data += chunk.toString("latin1")));
    socket.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0)));
    socket.on("error", reject);
  });
}

describe("absolute-form request targets", () => {
  it("are authenticated exactly like the origin-form path", async () => {
    for (const route of ["/api/v1/notifications/targets", "/api/v1/wanted?limit=1", "/api/v1/system/version"]) {
      expect(await rawStatus(route)).toBe(401);
      expect(await rawStatus(`http://elsewhere.test${route}`)).toBe(401);
      expect(await rawStatus(`https://mediarr.test:9494${route}`)).toBe(401);
    }
  });

  it("authenticates a doubled leading slash like the plain path", async () => {
    expect(await rawStatus("//api/v1/system/version")).toBe(401);
    expect(await rawStatus("http://elsewhere.test//api/v1/system/version")).toBe(401);
  });

  it("normalizes targets before routing", () => {
    expect(originFormTarget("http://x/api/v1/a?b=1")).toBe("/api/v1/a?b=1");
    expect(originFormTarget("/api/v1/a")).toBe("/api/v1/a");
    expect(originFormTarget("//api/v1/a?b=//c")).toBe("/api/v1/a?b=//c");
    expect(originFormTarget("*")).toBe("/");
    expect(originFormTarget(undefined)).toBe("/");
  });
});
