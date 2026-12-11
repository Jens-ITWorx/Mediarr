import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, afterAll, afterEach, it, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { SafeHttpClient } from "@mediarr/networking";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { searchArtworkUrl, podcastArtworkUrl } from "./routes/artwork.js";
let ctx: TestDbContext;
let runtime: Runtime;
let app: FastifyInstance;
let dir: string;
let cookie: string;
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-search-artwork-"));
  ctx = await createSqliteTestDb();
  runtime = createRuntime(ctx.handle.db, { dataDir: dir });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(dir, { recursive: true, force: true });
});
const response = (
  statusCode: number,
  headers: Record<string, string>,
  body = Buffer.from([255, 216, 255, 217])
) => ({
  statusCode,
  headers,
  body,
  url: "https://covers.openlibrary.org/fixture.jpg",
  text: () => "",
  json: () => ({}),
});
const get = (url: string) => app.inject({ method: "GET", url, headers: { cookie } });
it("proxies parsed podcast CDN artwork without changing the provider allowlist", async () => {
  const source = "https://podcast-images.example/cover.jpg";
  expect(searchArtworkUrl(ctx.handle.db, source)).toBeNull();
  expect(podcastArtworkUrl(ctx.handle.db, "http://podcast-images.example/cover.jpg")).toBeNull();
  const url = podcastArtworkUrl(ctx.handle.db, source)!;
  const request = vi.spyOn(SafeHttpClient.prototype, "request")
    .mockResolvedValueOnce(response(302, { location: "https://podcast-cdn.example/cover.jpg" }))
    .mockResolvedValueOnce(response(200, { "content-type": "image/jpeg" }));
  expect((await get(url)).statusCode).toBe(200);
  expect(request).toHaveBeenCalledTimes(2);
  expect((await get(url)).statusCode).toBe(200);
  expect(request).toHaveBeenCalledTimes(2);
});
it("rejects untrusted registration and unknown opaque tokens without requests or identity writes", async () => {
  const request = vi.spyOn(SafeHttpClient.prototype, "request");
  for (const url of [
    "http://image.tmdb.org/a.jpg",
    "https://127.0.0.1/a.jpg",
    "https://evil.example/a.jpg",
    "https://image.tmdb.org@evil.example/a.jpg",
    "https://archive.org/download/unrelated/a.jpg",
  ])
    expect(searchArtworkUrl(ctx.handle.db, url)).toBeNull();
  expect(
    (await get("/api/v1/artwork/search/00000000-0000-4000-8000-000000000000")).statusCode
  ).toBe(404);
  expect(request).not.toHaveBeenCalled();
  expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
});
it("requires authentication and follows approved CAA redirects through the image cache", async () => {
  const source =
    "https://coverartarchive.org/release-group/00000000-0000-4000-8000-000000000001/front-250";
  const destination =
    "https://archive.org/download/mbid-00000000-0000-4000-8000-000000000001/cover.jpg";
  const cdn =
    "https://dn721805.ca.archive.org/0/items/mbid-00000000-0000-4000-8000-000000000001/cover.jpg";
  const url = searchArtworkUrl(ctx.handle.db, source)!;
  expect(url).toMatch(/^\/api\/v1\/artwork\/search\/[a-f0-9-]+$/);
  expect(url).not.toContain("coverartarchive");
  expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
  const request = vi
    .spyOn(SafeHttpClient.prototype, "request")
    .mockResolvedValueOnce(response(307, { location: destination }))
    .mockResolvedValueOnce(response(302, { location: cdn }))
    .mockResolvedValueOnce(response(200, { "content-type": "image/jpeg" }));
  const image = await get(url);
  expect(image.statusCode).toBe(200);
  expect(image.headers["content-type"]).toContain("image/jpeg");
  expect(request.mock.calls.map((call) => call[0])).toEqual([source, destination, cdn]);
  expect(request.mock.calls.every((call) => call[1]?.redirect === "manual")).toBe(true);
  expect((await get(url)).statusCode).toBe(200);
  expect(request).toHaveBeenCalledTimes(3);
});
it("bounds an approved artwork redirect loop", async () => {
  const source = "https://covers.openlibrary.org/redirect-loop.jpg";
  const url = searchArtworkUrl(ctx.handle.db, source)!;
  const request = vi
    .spyOn(SafeHttpClient.prototype, "request")
    .mockResolvedValue(response(302, { location: source }));
  expect((await get(url)).statusCode).toBe(502);
  expect(request).toHaveBeenCalledTimes(4);
});
it.each([
  "http://127.0.0.1/private",
  "https://evil.example/image",
  "https://archive.org/download/unrelated/image",
  "https://dn721805.ca.archive.org/0/items/unrelated/image",
])("refuses unapproved redirect %s before fetching it", async (location) => {
  const source = `https://covers.openlibrary.org/b/id/${encodeURIComponent(location)}.jpg`;
  const url = searchArtworkUrl(ctx.handle.db, source)!;
  const request = vi
    .spyOn(SafeHttpClient.prototype, "request")
    .mockResolvedValue(response(302, { location }));
  expect((await get(url)).statusCode).toBe(502);
  expect(request).toHaveBeenCalledTimes(1);
});
it("rejects non-image responses", async () => {
  const url = searchArtworkUrl(ctx.handle.db, "https://covers.openlibrary.org/non-image.jpg")!;
  vi.spyOn(SafeHttpClient.prototype, "request").mockResolvedValue(
    response(200, { "content-type": "text/html" }, Buffer.from("<html>"))
  );
  expect((await get(url)).statusCode).toBe(502);
});
it("expires search tokens without fetching stale URLs", async () => {
  const url = searchArtworkUrl(ctx.handle.db, "https://covers.openlibrary.org/expired.jpg")!;
  const request = vi.spyOn(SafeHttpClient.prototype, "request");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60 * 1000);
  expect((await get(url)).statusCode).toBe(404);
  expect(request).not.toHaveBeenCalled();
});
it("renews the lifetime when a fresh search reuses an image", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const source = "https://covers.openlibrary.org/renewed.jpg";
  const url = searchArtworkUrl(ctx.handle.db, source)!;
  clock.mockReturnValue(start + 59 * 60 * 1000);
  expect(searchArtworkUrl(ctx.handle.db, source)).toBe(url);
  clock.mockReturnValue(start + 61 * 60 * 1000);
  vi.spyOn(SafeHttpClient.prototype, "request").mockResolvedValue(
    response(200, { "content-type": "image/jpeg" })
  );
  expect((await get(url)).statusCode).toBe(200);
});
