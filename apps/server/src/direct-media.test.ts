import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ExtractorError } from "@mediarr/creator";
import { SafeHttpClient } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { DirectMediaExtractor, resolveDirectMediaUrl } from "./services/directMediaExtractor.js";

/** Master TODO 97/307 — direct media-file URLs through the guarded HTTP client. */

describe("resolveDirectMediaUrl", () => {
  it("accepts one media file by extension and derives a stable id and title", () => {
    const first = resolveDirectMediaUrl("https://cdn.example.org/talks/Keynote_2026.mp4#t=10");
    expect(first).toMatchObject({
      kind: "video",
      title: "Keynote 2026",
      url: "https://cdn.example.org/talks/Keynote_2026.mp4",
    });
    expect(resolveDirectMediaUrl("https://cdn.example.org/talks/Keynote_2026.mp4")!.id).toBe(
      first!.id
    );
    expect(resolveDirectMediaUrl("https://cdn.example.org/a/show.MP3")).toMatchObject({
      kind: "audio",
    });
  });

  it("rejects pages, other schemes and embedded credentials", () => {
    expect(resolveDirectMediaUrl("https://example.org/watch")).toBeNull();
    expect(resolveDirectMediaUrl("ftp://example.org/a.mp4")).toBeNull();
    expect(resolveDirectMediaUrl("file:///etc/a.mp4")).toBeNull();
    expect(resolveDirectMediaUrl("https://user:pw@example.org/a.mp4")).toBeNull();
    expect(resolveDirectMediaUrl("not a url")).toBeNull();
    // malformed percent-encoding keeps the raw name instead of throwing
    expect(resolveDirectMediaUrl("https://x.example/a%E0%A4%A.mp4")).toMatchObject({
      kind: "video",
    });
  });
});

describe("DirectMediaExtractor.download", () => {
  let server: http.Server;
  let base: string;
  let dir: string;
  const http_ = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
  const blocked = new SafeHttpClient({ allowPrivateHosts: [], retries: 0 });

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-direct-"));
    server = http.createServer((req, res) => {
      if (req.url === "/ok/clip.mp4") {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end("synthetic video bytes");
      } else if (req.url === "/login/clip.mp4") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html>sign in</html>");
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await http_.close();
    await blocked.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  it("streams the file into staging", async () => {
    const result = await new DirectMediaExtractor(http_).download({
      url: `${base}/ok/clip.mp4`,
      stagingDir: dir,
    });
    expect(await readFile(result.mediaFile, "utf8")).toBe("synthetic video bytes");
    expect(result.sidecars).toEqual([]);
  });

  it("classifies an error page, a missing file and a private target", async () => {
    const extractor = new DirectMediaExtractor(http_);
    const login = await extractor
      .download({ url: `${base}/login/clip.mp4`, stagingDir: dir })
      .catch((err) => err);
    expect(login).toBeInstanceOf(ExtractorError);
    expect(login.kind).toBe("media-validation-failed");
    const missing = await extractor
      .download({ url: `${base}/gone/clip.mp4`, stagingDir: dir })
      .catch((err) => err);
    expect(missing.kind).toBe("deleted");
    // the default client has no LAN exemption: a private address is never fetched
    const lan = await new DirectMediaExtractor(blocked)
      .download({ url: `${base}/ok/clip.mp4`, stagingDir: dir })
      .catch((err) => err);
    expect(lan).toBeInstanceOf(ExtractorError);
    expect(lan.detail).toMatch(/blocked|private/i);
  });
});

describe("POST /creator-media with a direct media URL", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "mediarr-direct-route-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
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
    cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  });
  afterAll(async () => {
    await runtime.stop();
    await app.close();
    await dbCtx.cleanup();
    await rm(tmp, { recursive: true, force: true });
  });

  it("records one direct media item and queues the shared acquisition", async () => {
    const post = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/creator-media",
        headers: { cookie },
        payload: { url: "https://cdn.example.org/talks/Keynote_2026.mp4" },
      });
    const res = await post();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ provider: "direct", created: true, queued: true });
    const again = await post();
    expect(again.json()).toMatchObject({ mediaId: res.json().mediaId, created: false });
    const media = await dbCtx.handle.db
      .selectFrom("creator_media")
      .select(["provider", "title", "content_kind", "url"])
      .execute();
    expect(media).toEqual([
      {
        provider: "direct",
        title: "Keynote 2026",
        content_kind: "video",
        url: "https://cdn.example.org/talks/Keynote_2026.mp4",
      },
    ]);
    const jobs = await dbCtx.handle.db
      .selectFrom("jobs")
      .select("type")
      .where("type", "=", "creator.acquire")
      .execute();
    expect(jobs).toHaveLength(1);
  });

  it("refuses a direct link to a private or loopback host before recording anything", async () => {
    for (const url of [
      "http://127.0.0.1/a.mp4",
      "https://192.168.1.5/x.mp4",
      "http://localhost/a.mp3",
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/creator-media",
        headers: { cookie },
        payload: { url },
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it("still rejects a page URL that is neither a supported site nor a media file", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/creator-media",
      headers: { cookie },
      payload: { url: "https://example.org/some/page" },
    });
    expect(res.statusCode).toBe(400);
  });
});
