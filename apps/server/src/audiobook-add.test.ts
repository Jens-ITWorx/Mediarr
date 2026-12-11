import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Audiobook add flow (master TODO 124/126/128): Open Library work search (keyless, governed) with
 * author/year/cover disambiguation and library markers, then an edition created with the work id
 * and ISBN as identifiers. A local stub stands in for Open Library.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let stub: Server;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-add-"));
  stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/search.json") {
      return res.end(
        JSON.stringify({
          docs: [
            { key: "/works/OL27448W", title: "The Way of Kings", author_name: ["Brandon Sanderson"], first_publish_year: 2010, cover_i: 12345, isbn: ["9780765326355", "0765326353"], subject: ["Fantasy", "Epic"], language: ["eng"], edition_key: ["OL1M", "OL2M"] },
            { key: "/works/OL999W", title: "The Way of Kings (audio)", author_name: ["Someone Else"] },
            { title: "no key" },
          ],
        })
      );
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  process.env.OPENLIBRARY_ENDPOINT = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error", MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: ["127.0.0.1"] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.mode.setObserve(false);
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  delete process.env.OPENLIBRARY_ENDPOINT;
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  stub.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function api(method: string, url: string, body?: unknown) {
  return app.inject({ method: method as "GET", url: `/api/v1${url}`, headers: { cookie }, ...(body !== undefined ? { payload: body as object } : {}) });
}

describe("audiobook search → add", () => {
  it("searches works with disambiguation and drops docs without a work key", async () => {
    const res = await api("GET", "/audiobooks/search?q=way%20of%20kings");
    expect(res.statusCode).toBe(200);
    const body = res.json<{ configured: boolean; results: { olid: string; title: string; authors: string[]; firstPublishYear: number | null; coverUrl: string | null; isbns: string[]; editionCount: number; editionId: string | null }[] }>();
    expect(body.configured).toBe(true);
    expect(body.results[0]?.coverUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
    expect(body.results.map((r) => [r.olid, r.title, r.authors[0], r.firstPublishYear, r.coverUrl != null, r.isbns.length, r.editionCount, r.editionId])).toEqual([
      ["OL27448W", "The Way of Kings", "Brandon Sanderson", 2010, true, 2, 2, null],
      ["OL999W", "The Way of Kings (audio)", "Someone Else", null, false, 0, 0, null],
    ]);
    expect((await api("GET", "/audiobooks/search?q=w")).statusCode).toBe(400);
  });

  it("creates the work + edition with Open Library and ISBN identifiers, shows it in the library, and the search marks it", async () => {
    const res = await api("POST", "/audiobooks", {
      author: "Brandon Sanderson",
      title: "The Way of Kings",
      firstPublishedYear: 2010,
      isbn: "9780765326355",
      narrators: ["Michael Kramer", "Kate Reading"],
      language: "en",
      abridged: false,
      identifiers: [
        { type: "openlibrary-work", value: "OL27448W", provider: "openlibrary" },
        { type: "isbn", value: "9780765326355", provider: "openlibrary" },
      ],
    });
    expect(res.statusCode).toBe(201);
    const { editionId } = res.json<{ editionId: string }>();
    const detail = (await api("GET", `/audiobooks/${editionId}`)).json<{ edition: { title: string; author: string; narrators: string[]; isbn: string | null } }>();
    expect(detail.edition).toMatchObject({ title: "The Way of Kings", author: "Brandon Sanderson", narrators: ["Michael Kramer", "Kate Reading"], isbn: "9780765326355" });
    const search = (await api("GET", "/audiobooks/search?q=way%20of%20kings")).json<{ results: { olid: string; editionId: string | null }[] }>();
    expect(search.results[0]!.editionId).toBe(editionId);
    // the same narrator set / language / abridged state is a duplicate, not a second edition
    const again = await api("POST", "/audiobooks", { author: "Brandon Sanderson", title: "The Way of Kings", narrators: ["Michael Kramer", "Kate Reading"], language: "en", abridged: false });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ editionId, duplicate: true });
  });
});
