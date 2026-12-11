import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerErrorHandling } from "./plugins/errors.js";
import { gzipSync } from "node:zlib";
import { webStaticOptions } from "./app.js";

/** Audit W10: a stale tab asking for a removed chunk gets a 404, never the HTML shell. */
describe("SPA fallback and built assets", () => {
  let dir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mediarr-spa-"));
    mkdirSync(path.join(dir, "assets"));
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Mediarr</title>");
    writeFileSync(path.join(dir, "assets", "index-abc.js"), "export {};");
    writeFileSync(path.join(dir, "assets", "index-abc.js.gz"), gzipSync("export {};"));
    app = Fastify();
    registerErrorHandling(app, { spaFallback: true });
    await app.register(fastifyStatic, webStaticOptions(dir));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves the shell for unknown app routes", async () => {
    const response = await app.inject({ method: "GET", url: "/movies/123" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
  });

  it("sends the precompressed copy and lets the browser keep hashed assets", async () => {
    const asset = await app.inject({
      method: "GET",
      url: "/assets/index-abc.js",
      headers: { "accept-encoding": "gzip" },
    });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["content-encoding"]).toBe("gzip");
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

    const shell = await app.inject({ method: "GET", url: "/movies/123" });
    expect(shell.headers["cache-control"]).toBe("no-cache");
    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.headers["cache-control"]).toBe("no-cache");
  });

  it("serves an existing asset and answers a missing asset with a JSON 404", async () => {
    const existing = await app.inject({ method: "GET", url: "/assets/index-abc.js" });
    expect(existing.statusCode).toBe(200);
    expect(existing.headers["content-type"]).toContain("javascript");

    const missing = await app.inject({ method: "GET", url: "/assets/page-gone123.js" });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["content-type"]).not.toContain("text/html");
    expect(missing.json()).toMatchObject({ code: "NOT_FOUND" });
  });
});
