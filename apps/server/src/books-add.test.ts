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

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let stub: Server;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-books-add-"));
  stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/search.json") {
      res.end(JSON.stringify({
        docs: [
          {
            key: "/works/OL893415W",
            title: "Dune",
            author_name: ["Frank Herbert"],
            first_publish_year: 1965,
            cover_i: 123,
            isbn: ["9780441172719"],
            subject: ["Science fiction"],
            language: ["eng"],
            edition_key: ["OL1M", "OL2M"],
          },
          { title: "provider row without a stable work key" },
        ],
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  process.env.OPENLIBRARY_ENDPOINT = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 10_000,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: ["127.0.0.1"] },
  });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  delete process.env.OPENLIBRARY_ENDPOINT;
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  stub.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function api(method: "GET" | "POST", url: string, body?: unknown) {
  return app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
}

describe("Books catalogue search → add", () => {
  it("keeps provider discovery read-only and returns stable-work candidates only", async () => {
    const before = await dbCtx.handle.db.selectFrom("works").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
    const response = await api("GET", "/books/search?q=dune");
    expect(response.statusCode).toBe(200);
    const body = response.json<{ configured: boolean; results: { olid: string; title: string; authors: string[]; firstPublishYear: number | null; workId: string | null }[] }>();
    expect(body.configured).toBe(true);
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({
      olid: "OL893415W",
      title: "Dune",
      authors: ["Frank Herbert"],
      firstPublishYear: 1965,
      workId: null,
      coverUrl: expect.stringMatching(/^\/api\/v1\/artwork\/search\//),
    });
    const after = await dbCtx.handle.db.selectFrom("works").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n));
    expect((await api("GET", "/books/search?q=d")).statusCode).toBe(400);
  });

  it("creates one provider-identified Work with explicit format targets and reuses it on replay", async () => {
    const created = await api("POST", "/books", {
      olid: "OL893415W",
      title: "Dune",
      author: "Frank Herbert",
      firstPublishedYear: 1965,
      formats: [
        { format: "epub", requirement: "required" },
        { format: "pdf", requirement: "optional" },
      ],
    });
    expect(created.statusCode).toBe(201);
    const workId = created.json<{ workId: string; existed: boolean }>().workId;

    const aliases = await dbCtx.handle.db
      .selectFrom("external_aliases")
      .select(["provider", "namespace", "value"])
      .where("identity_id", "=", workId)
      .execute();
    expect(aliases).toContainEqual({ provider: "openlibrary", namespace: "work", value: "OL893415W" });

    const targets = await dbCtx.handle.db
      .selectFrom("book_format_targets")
      .select(["format", "requirement", "state", "monitored"])
      .where("work_identity_id", "=", workId)
      .orderBy("format")
      .execute();
    expect(targets).toEqual([
      { format: "epub", requirement: "required", state: "wanted", monitored: 1 },
      { format: "pdf", requirement: "optional", state: "wanted", monitored: 1 },
    ]);

    const library = (await api("GET", "/books/authors")).json<{ authors: { name: string; works: { identityId: string; title: string; posterUrl: string | null; formats: { format: string; requirement: string }[] }[] }[] }>();
    const frank = library.authors.find((author) => author.name === "Frank Herbert")!;
    expect(frank.works.find((work) => work.identityId === workId)).toMatchObject({
      title: "Dune",
      posterUrl: null,
      formats: [
        { format: "epub", requirement: "required" },
        { format: "pdf", requirement: "optional" },
      ],
    });

    const replay = await api("POST", "/books", {
      olid: "OL893415W",
      title: "A provider rename must not create a second Work",
      author: "Frank Herbert",
      formats: [{ format: "mobi", requirement: "required" }],
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ workId, existed: true });
    const workCount = await dbCtx.handle.db.selectFrom("works").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
    expect(Number(workCount.n)).toBe(1);

    const search = (await api("GET", "/books/search?q=dune")).json<{ results: { olid: string; workId: string | null }[] }>();
    expect(search.results[0]).toMatchObject({ olid: "OL893415W", workId });
  });
});
