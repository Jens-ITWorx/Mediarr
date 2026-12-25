import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import type { RemoteListItem } from "@mediarr/metadata";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let dbCtx: TestDbContext;
let runtime: Runtime;
let app: FastifyInstance;
let dir: string;
let cookie: string;
let fetches = 0;
const remoteByName = new Map<string, RemoteListItem[]>();
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-list-preview-"));
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, { dataDir: dir, pollMs: 20 });
  runtime.listSync.register({
    kind: "preview-fixture",
    fetchItems: async (source) => {
      fetches++;
      return (
        remoteByName.get(source.name) ?? [{ externalKey: "arrival", title: "Arrival", year: 2016 }]
      );
    },
  });
  // Expose the deterministic offline adapter in the same catalogue the creation API validates.
  vi.spyOn(runtime, "listSourceKinds").mockReturnValue(["url", "preview-fixture"]);
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(dir, "no-dist"),
  });
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "list-preview-fixture-password" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.engine.start();
});

async function createFixtureList(
  name: string,
  items: RemoteListItem[],
  options: Record<string, unknown> = {}
) {
  remoteByName.set(name, items);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/import-lists",
    headers: { cookie },
    payload: { name, kind: "preview-fixture", domain: "movie", enabled: true, ...options },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().id as string;
}

async function syncList(id: string) {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/import-lists/${id}/sync`,
    headers: { cookie },
  });
  expect(response.statusCode, response.body).toBe(202);
  const jobId = response.json().jobId as string;
  await expect
    .poll(async () => (await runtime.engine.get(jobId))?.status, { timeout: 10000 })
    .toBe("succeeded");
  const job = await runtime.engine.get(jobId);
  return JSON.parse(job!.result!) as {
    skipped?: string;
    newlyAbsent?: string[];
    materialized?: {
      added: number;
      monitored: number;
      existing: number;
      skipped: number;
      errors: string[];
    };
  };
}
afterAll(async () => {
  await runtime?.stop();
  await app?.close();
  await dbCtx?.cleanup();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("previews a new paused source remotely without changing snapshots, schedule or media", async () => {
  const id = await runtime.listSync.createSource({
    name: "Preview",
    kind: "preview-fixture",
    domain: "movie",
    enabled: false,
  });
  const before = await dbCtx.handle.db
    .selectFrom("list_sources")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  const snapshot = await app.inject({
    method: "GET",
    url: `/api/v1/import-lists/${id}/preview`,
    headers: { cookie },
  });
  expect(snapshot.json().items).toEqual([]);
  expect(fetches).toBe(0);
  const live = await app.inject({
    method: "GET",
    url: `/api/v1/import-lists/${id}/preview?refresh=1`,
    headers: { cookie },
  });
  expect(live.statusCode).toBe(200);
  expect(live.json()).toMatchObject({ readOnly: true, input: "remote", counts: { WOULD_ADD: 1 } });
  expect(fetches).toBe(1);
  expect(
    await dbCtx.handle.db.selectFrom("list_items").selectAll().where("source_id", "=", id).execute()
  ).toEqual([]);
  expect(await dbCtx.handle.db.selectFrom("movies").selectAll().execute()).toEqual([]);
  expect(
    await dbCtx.handle.db
      .selectFrom("list_sources")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst()
  ).toEqual(before);
});

it("rejects stale profile edits atomically and permits inherited policy", async () => {
  const id = await createFixtureList("Profile edit", [], { enabled: false });
  const before = await dbCtx.handle.db
    .selectFrom("list_sources")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  const rejected = await app.inject({
    method: "PUT",
    url: `/api/v1/import-lists/${id}`,
    headers: { cookie },
    payload: { qualityProfileId: "missing-profile", name: "Must not change", enabled: true },
  });
  expect(rejected.statusCode, rejected.body).toBe(409);
  expect(
    await dbCtx.handle.db
      .selectFrom("list_sources")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).toEqual(before);
  const inherited = await app.inject({
    method: "PUT",
    url: `/api/v1/import-lists/${id}`,
    headers: { cookie },
    payload: { qualityProfileId: null, name: "Inherited" },
  });
  expect(inherited.statusCode, inherited.body).toBe(200);
  expect(
    await dbCtx.handle.db
      .selectFrom("list_sources")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).toMatchObject({ quality_profile_id: null, name: "Inherited", enabled: 0 });
});

it("only accepts a folder and quality profile that new titles can be given", async () => {
  const request = (method: "POST" | "PUT", url: string, payload: Record<string, unknown>) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, payload });
  const rootFor = async (domain: string) => {
    const response = await request("POST", "/root-folders", {
      domain,
      path: path.join(dir, `routing-${domain}`),
      label: `Routing ${domain}`,
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().id as string;
  };
  const movieRoot = await rootFor("movie");
  const seriesRoot = await rootFor("series");
  const now = new Date().toISOString();
  const profile = { id: "list-routing-profile" };
  await dbCtx.handle.db
    .insertInto("quality_profiles")
    .values({
      ...profile,
      name: "List routing",
      items: '["WEBDL-1080p"]',
      cutoff: "WEBDL-1080p",
      upgrades_allowed: 1,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: "{}",
      size_limits: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
  const base = { name: "Routed", kind: "preview-fixture", domain: "movie", enabled: false };
  for (const [payload, message] of [
    [{ targetRoot: "missing-folder" }, "not a registered library folder"],
    [{ targetRoot: seriesRoot }, "not a registered library folder"],
    [{ qualityProfileId: "missing-profile" }, "no longer exists"],
    [{ domain: "book", targetRoot: movieRoot }, "cannot have its own folder"],
  ] as const) {
    const refused = await request("POST", "/import-lists", { ...base, ...payload });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().message).toContain(message);
    expect(refused.json().displayMessage?.key).toMatch(/^successMessage\.preview\./);
  }
  const stored = () =>
    dbCtx.handle.db.selectFrom("list_sources").selectAll().where("name", "=", "Routed").execute();
  expect(await stored()).toEqual([]);

  const routing = { targetRoot: movieRoot, qualityProfileId: profile.id };
  const created = await request("POST", "/import-lists", { ...base, ...routing });
  expect(created.statusCode, created.body).toBe(201);
  const url = `/import-lists/${created.json().id as string}`;
  expect((await stored())[0]).toMatchObject({
    target_root: movieRoot,
    quality_profile_id: profile.id,
  });
  expect((await request("PUT", url, { targetRoot: seriesRoot, name: "Renamed" })).statusCode).toBe(409);
  expect((await stored())[0]).toMatchObject({ target_root: movieRoot });
  const cleared = await request("PUT", url, { targetRoot: null, qualityProfileId: null });
  expect(cleared.statusCode, cleared.body).toBe(200);
  expect((await stored())[0]).toMatchObject({ target_root: null, quality_profile_id: null });
});

it("validates year ranges and saves URL/filter edits without enabling a paused source", async () => {
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/import-lists",
    headers: { cookie },
    payload: {
      name: "Review first",
      kind: "url",
      domain: "movie",
      url: "https://example.com/one.json",
      enabled: false,
    },
  });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const bad = await app.inject({
    method: "PUT",
    url: `/api/v1/import-lists/${id}`,
    headers: { cookie },
    payload: { filters: { minYear: 2025, maxYear: 2000 } },
  });
  expect(bad.statusCode).toBe(400);
  const changed = await app.inject({
    method: "PUT",
    url: `/api/v1/import-lists/${id}`,
    headers: { cookie },
    payload: {
      url: "https://example.com/two.json",
      filters: { minYear: 2000, excludeTitleContains: "trailer" },
    },
  });
  expect(changed.statusCode).toBe(200);
  const source = await dbCtx.handle.db
    .selectFrom("list_sources")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(source.url).toBe("https://example.com/two.json");
  expect(Number(source.enabled)).toBe(0);
  expect(JSON.parse(source.filters)).toEqual({ minYear: 2000, excludeTitleContains: "trailer" });
  const enabled = await app.inject({
    method: "PUT",
    url: `/api/v1/import-lists/${id}`,
    headers: { cookie },
    payload: { enabled: true },
  });
  expect(enabled.statusCode).toBe(200);
  const afterEnable = await dbCtx.handle.db
    .selectFrom("list_sources")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(afterEnable.filters)).toEqual({
    minYear: 2000,
    excludeTitleContains: "trailer",
  });
  expect(afterEnable.url).toBe(source.url);
});

it("reports a recoverable preview failure without exposing provider secrets or mutating the snapshot", async () => {
  const id = await createFixtureList("Unavailable preview", [], { enabled: false });
  const fetch = vi
    .spyOn(runtime.listSync, "fetchPreviewItems")
    .mockRejectedValueOnce(
      new Error(
        "https://fixture.invalid/list?token=secret-fixture-token returned private-response-body"
      )
    );
  try {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/import-lists/${id}/preview?refresh=1`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(502);
    expect(response.body).toContain("then retry");
    expect(response.body).not.toContain("secret-fixture-token");
    expect(response.body).not.toContain("private-response-body");
    expect(
      await dbCtx.handle.db
        .selectFrom("list_items")
        .selectAll()
        .where("source_id", "=", id)
        .execute()
    ).toEqual([]);
  } finally {
    fetch.mockRestore();
  }
});

it("executes the API sync job into monitored library identities and replays without duplicates or remote-removal deletion", async () => {
  const existingId = await new MovieRepository(dbCtx.handle.db).create({
    title: "List existing fixture",
    year: 2024,
    monitored: false,
  });
  const id = await createFixtureList(
    "Runtime materialization",
    [
      { externalKey: "new", title: "List new fixture", year: 2025 },
      { externalKey: "existing", title: "List existing fixture", year: 2024 },
      { externalKey: "filtered", title: "List old fixture", year: 1990 },
    ],
    { filters: { minYear: 2000 } }
  );
  expect((await syncList(id)).materialized).toMatchObject({
    added: 1,
    monitored: 1,
    skipped: 1,
    errors: [],
  });
  const rows = await dbCtx.handle.db
    .selectFrom("movies")
    .selectAll()
    .where("title", "like", "List % fixture")
    .execute();
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => Number(row.monitored) === 1)).toBe(true);
  expect(rows.find((row) => row.title === "List existing fixture")?.identity_id).toBe(existingId);
  const source = await dbCtx.handle.db
    .selectFrom("list_sources")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(source.health).toBe("healthy");
  expect(source.last_run_at).not.toBeNull();
  expect(source.items_last_run).toBe(3);
  expect((await syncList(id)).materialized).toMatchObject({ added: 0, existing: 2, skipped: 1 });
  remoteByName.set("Runtime materialization", []);
  expect((await syncList(id)).newlyAbsent).toHaveLength(3);
  expect(
    await dbCtx.handle.db
      .selectFrom("movies")
      .selectAll()
      .where("title", "like", "List % fixture")
      .execute()
  ).toHaveLength(2);
});

it("skips a queued paused source before fetching or changing its saved snapshot", async () => {
  const id = await createFixtureList(
    "Paused runtime fixture",
    [{ externalKey: "paused", title: "Never materialize paused", year: 2025 }],
    { enabled: false }
  );
  const before = fetches;
  const source = await dbCtx.handle.db
    .selectFrom("list_sources")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect((await syncList(id)).skipped).toContain("paused");
  expect(fetches).toBe(before);
  expect(
    await dbCtx.handle.db.selectFrom("list_items").selectAll().where("source_id", "=", id).execute()
  ).toEqual([]);
  expect(
    await dbCtx.handle.db
      .selectFrom("list_sources")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).toEqual(source);
});

it("materializes corrected remote metadata on replay instead of keeping an old rejected snapshot forever", async () => {
  const id = await createFixtureList(
    "Corrected runtime fixture",
    [{ externalKey: "stable", title: "Preliminary list title", year: 1990 }],
    { filters: { minYear: 2020 } }
  );
  expect((await syncList(id)).materialized).toMatchObject({ added: 0, skipped: 1 });
  remoteByName.set("Corrected runtime fixture", [
    { externalKey: "stable", title: "Corrected list title", year: 2024 },
  ]);
  expect((await syncList(id)).materialized).toMatchObject({ added: 1, skipped: 0 });
  expect(
    await dbCtx.handle.db
      .selectFrom("movies")
      .select(["title", "year"])
      .where("title", "=", "Corrected list title")
      .executeTakeFirst()
  ).toEqual({ title: "Corrected list title", year: 2024 });
});

it("connects verified book materialization to the canonical wanted-format flow without replacing operator targets on replay", async () => {
  const search = vi.spyOn(runtime.openLibrary!, "searchWorks").mockResolvedValue([
    {
      olid: "OL987654321W",
      title: "Runtime book fixture",
      firstPublishYear: 2024,
      authors: ["Runtime Fixture Author"],
      coverUrl: null,
      isbns: [],
      subjects: [],
      languages: [],
      editionCount: 1,
    },
  ]);
  try {
    const id = await createFixtureList(
      "Book runtime fixture",
      [{ externalKey: "book", title: "Runtime book fixture", year: 2024 }],
      { domain: "book" }
    );
    expect((await syncList(id)).materialized).toMatchObject({ added: 1, errors: [] });
    expect(search).toHaveBeenCalledTimes(1);
    const work = await dbCtx.handle.db
      .selectFrom("works")
      .selectAll()
      .where("title", "=", "Runtime book fixture")
      .executeTakeFirstOrThrow();
    expect(Number(work.monitored)).toBe(1);
    expect(await runtime.bookMonitoring.targetsFor(work.identity_id)).toMatchObject([
      { format: "epub", monitored: true, requirement: "required", state: "wanted" },
    ]);
    // List evidence creates an intentionally paused Author. Work/format intent
    // must remain stored without silently overriding that parent preference.
    const author = await dbCtx.handle.db
      .selectFrom("authors")
      .selectAll()
      .where("identity_id", "=", work.author_identity_id)
      .executeTakeFirstOrThrow();
    expect(author.monitored).toBe(0);
    expect(
      (await runtime.bookMonitoring.wanted()).some(
        (item) => item.workIdentityId === work.identity_id
      )
    ).toBe(false);
    const resume = await app.inject({
      method: "PUT",
      url: `/api/v1/books/authors/${author.identity_id}/monitoring`,
      headers: { cookie },
      payload: { expectedMonitored: false, monitored: true },
    });
    expect(resume.statusCode, resume.body).toBe(200);
    expect(
      (await runtime.bookMonitoring.wanted()).some(
        (item) => item.workIdentityId === work.identity_id && item.format === "epub"
      )
    ).toBe(true);
    const pause = await app.inject({
      method: "PUT",
      url: `/api/v1/books/authors/${author.identity_id}/monitoring`,
      headers: { cookie },
      payload: { expectedMonitored: true, monitored: false },
    });
    expect(pause.statusCode, pause.body).toBe(200);
    await runtime.bookMonitoring.setTargets(work.identity_id, [
      { format: "pdf", monitored: false, requirement: "optional" },
    ]);
    expect((await syncList(id)).materialized).toMatchObject({ added: 0, existing: 1 });
    expect(search).toHaveBeenCalledTimes(1);
    expect(await runtime.bookMonitoring.targetsFor(work.identity_id)).toMatchObject([
      { format: "pdf", monitored: false, requirement: "optional" },
    ]);
    expect(
      await dbCtx.handle.db
        .selectFrom("authors")
        .selectAll()
        .where("identity_id", "=", author.identity_id)
        .executeTakeFirstOrThrow()
    ).toEqual(author);
    expect(
      (await runtime.bookMonitoring.wanted()).some(
        (item) => item.workIdentityId === work.identity_id
      )
    ).toBe(false);
  } finally {
    search.mockRestore();
  }
});
