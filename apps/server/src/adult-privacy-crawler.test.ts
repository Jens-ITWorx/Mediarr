import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { AdultRepository } from "@mediarr/adult";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { registerPrivateCorrelation } from "./services/adultScope.js";

/**
 * Privacy-boundary acceptance gate (master TODO 259). Seeds adult data across the shared tables,
 * then calls EVERY registered GET route (with the adult ids as path parameters) as users outside
 * the adult scope and asserts that no response mentions the canary title, an adult id, an adult
 * ref or the adult library path. A permitted user in an enabled domain must see the canary, which
 * proves the data is reachable at all.
 */
const CANARY = "CANARY-ADULT-7f3a";
const PASSWORD = "correct-horse-battery";
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let adminCookie: string, adminId: string, viewerCookie: string;
const routes: string[] = [];
let ids: { item: string; studio: string; performer: string; file: string; grab: string; job: string };
let adultRoot: string;

const call = (cookie: string, method: "GET" | "PUT" | "POST", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: url.startsWith("/api/") ? url : `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload: payload as never } : {}),
  });

// Streams and long polls never finish inside inject; they are covered by their own tests.
const SKIP = [/\/stream$/, /\/events\/stream/, /\/sse/, /\/ws$/, /\/feed\.ics/, /\/compat\//];

function concrete(url: string): string {
  return url.replace(/:([A-Za-z]+)/g, (_m, name: string) => {
    const lower = name.toLowerCase();
    if (lower.includes("file")) return ids.file;
    if (lower.includes("studio")) return ids.studio;
    if (lower.includes("performer")) return ids.performer;
    if (lower.includes("grab")) return ids.grab;
    if (lower.includes("job")) return ids.job;
    if (lower === "kind" || lower === "domain") return "adult";
    return ids.item;
  });
}

/** What a response reveals beyond the caller's own input (an id echoed from the URL is not news). */
function leaks(body: string, url: string): string[] {
  const found = [];
  if (body.includes(CANARY)) found.push("canary title");
  for (const [name, value] of Object.entries(ids))
    if (body.includes(value) && !url.includes(value)) found.push(`${name} id`);
  if (/adult-(scene|movie|studio|performer):/.test(body)) found.push("adult ref");
  if (body.includes(adultRoot.replace(/\\/g, "\\\\")) || body.includes(adultRoot)) found.push("adult root path");
  return found;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-adult-crawler-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 30, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
    onRoute: (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      if (methods.includes("GET")) routes.push(r.url);
    },
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: PASSWORD },
  });
  adminCookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  adminId = (await call(adminCookie, "GET", "/auth/session")).json().user.id;
  await call(adminCookie, "POST", "/admin/users", {
    username: "viewer",
    password: PASSWORD,
    role: "user",
    adminPassword: PASSWORD,
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "viewer", password: PASSWORD },
  });
  viewerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  // -- seed adult data across shared tables -------------------------------------------------
  const db = dbCtx.handle.db;
  adultRoot = runtime.workbench.roots().find((root) => root.id === "library:adult")!.path;
  const repo = new AdultRepository(db);
  const studio = await repo.createStudio({ name: `${CANARY} Studio`, stashdbId: "stash-studio-canary" });
  const performer = await repo.createPerformer({ name: `${CANARY} Performer` });
  const item = await repo.createItem({
    kind: "scene",
    title: CANARY,
    studioIdentityId: studio,
    releaseDate: "2024-01-15",
    performers: [{ identityId: performer }],
  });
  const file = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id: file,
      path: path.join(adultRoot, `${CANARY} Studio`, `${CANARY}.mp4`),
      size_bytes: 1234,
      mtime: now,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: "1",
      inode: "42",
      link_count: 1,
      quick_hash: "hash",
      import_quality: "WEBDL-1080p",
      post_processing_until: null,
    })
    .execute();
  await db.updateTable("adult_scenes").set({ file_asset_id: file }).where("identity_id", "=", item).execute();
  const ref = `adult-scene:${item}`;
  await runtime.events.append("import.completed", {
    resourceRef: ref,
    correlationId: "corr-adult-1",
    payload: { title: CANARY, path: path.join(adultRoot, CANARY) },
  });
  const job = await runtime.engine.enqueue("acquire.search", { resourceRef: ref }, { resourceRef: ref, correlationId: "corr-adult-1" });
  // an event under the private correlation that carries no ref of its own
  await runtime.events.append("download.progress", {
    correlationId: "corr-adult-1",
    payload: { releaseTitle: `${CANARY}.XXX.1080p` },
  });
  const grab = randomUUID();
  await db
    .insertInto("grabs")
    .values({
      id: grab,
      resource_ref: ref,
      release_title: `${CANARY}.Studio.24.01.15.XXX.1080p-GRP`,
      correlation_id: "corr-adult-1",
      status: "imported",
      grabbed_at: now,
      output_path: path.join(tmp, "downloads", CANARY),
    } as never)
    .execute();
  // the blocklist (ledger #269): a failed adult grab, a failed grab with a non-adult ref under the
  // private correlation, and a manual entry for the adult ref
  await registerPrivateCorrelation(db, "corr-adult-1");
  for (const [resourceRef, title] of [
    [ref, `${CANARY}.Studio.24.01.15.XXX.720p-BAD`],
    [`movie:${randomUUID()}`, `${CANARY}.Private.Correlation.1080p-BAD`],
  ] as const)
    await db
      .insertInto("grabs")
      .values({
        id: randomUUID(),
        resource_ref: resourceRef,
        release_title: title,
        correlation_id: "corr-adult-1",
        status: "failed",
        failure_reason: `client_rejected: ${CANARY} rejected`,
        grabbed_at: now,
      } as never)
      .execute();
  await db
    .insertInto("release_blocklist")
    .values({
      id: randomUUID(),
      source: "manual",
      resource_ref: ref,
      release_title: `${CANARY}.Manual.Block`,
      grab_id: null,
      reason: CANARY,
      created_at: now,
      created_by: null,
      removed_at: null,
      removed_by: null,
    })
    .execute();
  // a recycled adult file and a removal tombstone carry the title only as free text
  await db
    .insertInto("recycle_items")
    .values({
      id: randomUUID(),
      original_path: path.join(adultRoot, `${CANARY}.old.mp4`),
      recycle_path: path.join(tmp, "recycle", "x"),
      size_bytes: 1,
      reason: `file removed and adult-scene unmonitored: ${CANARY}`,
      deleted_at: now,
      retention_until: now,
      restored_at: null,
      purged_at: null,
    })
    .execute();
  await db
    .insertInto("deletion_tombstones")
    .values({
      id: randomUUID(),
      resource_ref: ref,
      identity_id: item,
      title: CANARY,
      year: 2024,
      reason: "manually_deleted",
      detail: null,
      blocks_reacquire: 1,
      created_at: now,
      created_by: null,
      cleared_at: null,
    } as never)
    .execute();
  // the last integrity scan found an adult copy that lost its hardlink (a potential duplicate)
  await db
    .insertInto("app_settings")
    .values({
      key: "integrity.lastReport",
      value: JSON.stringify({
        scannedAt: now,
        brokenHardlinks: [{ libraryPath: path.join(adultRoot, `${CANARY} Studio`, `${CANARY}.mp4`), wasteBytes: 1234 }],
      }),
      updated_at: now,
    })
    .execute();
  // the private integrity pass over the adult root found an untracked adult file
  await db
    .insertInto("app_settings")
    .values({
      key: "integrity.adultReport",
      value: JSON.stringify({
        scannedAt: now,
        filesOnDisk: 2,
        inventorySize: 1,
        markedMissing: 0,
        unavailableAssets: 0,
        unknownFiles: [path.join(adultRoot, `${CANARY} Studio`, `${CANARY} untracked.mp4`)],
      }),
      updated_at: now,
    })
    .execute();
  ids = { item, studio, performer, file, grab, job };
}, 180_000);

afterAll(async () => {
  await app?.close();
  await dbCtx?.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function crawl(cookie: string) {
  const failures: string[] = [];
  for (const route of [...new Set(routes)].sort()) {
    if (!route.startsWith("/api/v1/") || SKIP.some((pattern) => pattern.test(route))) continue;
    const url = concrete(route);
    const res = await call(cookie, "GET", url);
    const found = leaks(res.body, url);
    if (found.length) failures.push(`${route} -> ${res.statusCode}: ${found.join(", ")}`);
  }
  // Query-bearing routes never receive the adult ids from path parameters; name them explicitly.
  const ref = `adult-scene:${ids.item}`;
  for (const url of [
    `/library/rename-preview?resourceRef=${ref}`,
    `/library/rename-operations?resourceRef=${ref}`,
    `/library/rename-review?resourceRef=${ref}&fileAssetId=${ids.file}`,
    `/blocklist?resourceRef=${ref}`,
  ]) {
    const res = await call(cookie, "GET", url);
    const found = leaks(res.body, url);
    if (found.length) failures.push(`${url} -> ${res.statusCode}: ${found.join(", ")}`);
  }
  return failures;
}

describe("adult privacy crawler (TODO 259)", () => {
  it("leaks nothing to an administrator without the permission", async () => {
    expect(await crawl(adminCookie)).toEqual([]);
  }, 600_000);

  it("leaks nothing to a viewer, even with the domain enabled", async () => {
    await call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, { granted: true, adminPassword: PASSWORD });
    await call(adminCookie, "PUT", "/adult/settings", { enabled: true });
    expect(await crawl(viewerCookie)).toEqual([]);
  }, 600_000);

  it("leaks nothing to a permitted administrator while the domain is disabled", async () => {
    await call(adminCookie, "PUT", "/adult/settings", { enabled: false });
    expect(await crawl(adminCookie)).toEqual([]);
  }, 600_000);

  it("shows the canary to a permitted administrator in an enabled domain (positive control)", async () => {
    await call(adminCookie, "PUT", "/adult/settings", { enabled: true });
    const item = await call(adminCookie, "GET", `/adult/items/${ids.item}`);
    expect(item.body).toContain(CANARY);
    expect((await call(adminCookie, "GET", "/events?limit=200")).body).toContain(CANARY);
    expect((await call(adminCookie, "GET", "/import-lists/tombstones")).body).toContain(CANARY);
    expect((await call(adminCookie, "GET", "/operations/undo")).body).toContain(CANARY);
    const blocklist = await call(adminCookie, "GET", `/blocklist?resourceRef=adult-scene:${ids.item}`);
    expect(blocklist.statusCode).toBe(200);
    expect(blocklist.json().total).toBe(2);
    expect((await call(adminCookie, "GET", "/blocklist")).body).toContain(".Private.Correlation.");
  });
});
