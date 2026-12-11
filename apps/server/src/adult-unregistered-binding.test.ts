import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * An untracked video under the adult library root can be bound to an existing adult item through
 * the shared Workbench unregistered-media flow — and only by a caller inside the adult privacy
 * scope. The real Library Integrity job keeps the adult root out of its public report, job result
 * and completion event and records adult findings in a private report. Outside the scope
 * (administrators included, and everyone while the domain is disabled) an adult finding does not
 * exist: every candidate route answers exactly as for an unknown id and nothing is counted.
 */
const PASSWORD = "correct-horse-battery";
const TITLE = "CANARY-ADULT-BIND-91c2";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let plainCookie: string, permittedCookie: string;
let sceneId: string, movieId: string, adultSource: string, candidateId: string;
let adultRoot: string, movieStray: string, vanishedAdultId: string, trackedAdultPath: string;
let integrityJobId: string;

const call = (cookie: string, method: "GET" | "PUT" | "POST", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload: payload as never } : {}),
  });
const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
const db = () => dbCtx.handle.db;
const targetsUrl = (id: string, query = "") =>
  `/workbench/unregistered-media/${encodeURIComponent(id)}/targets?query=${encodeURIComponent(query)}`;
const bindUrl = (id: string) => `/workbench/unregistered-media/${encodeURIComponent(id)}/bind`;

async function writeSetting(key: string, report: unknown): Promise<void> {
  const now = new Date().toISOString();
  const value = JSON.stringify(report);
  await db()
    .insertInto("app_settings")
    .values({ key, value, updated_at: now })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
    .execute();
}

async function readSetting(key: string): Promise<Record<string, unknown> | null> {
  const row = await db()
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  return row ? (JSON.parse(row.value) as Record<string, unknown>) : null;
}

/** Runs the real `library.integrity` handler through the durable job engine. */
async function runIntegrity(): Promise<string> {
  const jobId = await runtime.engine.enqueue("library.integrity", null, {});
  await runtime.engine.start();
  for (let i = 0; i < 200; i++) {
    const job = await runtime.engine.get(jobId);
    if (job?.status === "succeeded" || job?.status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const job = await runtime.engine.get(jobId);
  expect(job?.status, JSON.stringify(job)).toBe("succeeded");
  return jobId;
}

const fileAsset = (filePath: string, createdAt = new Date().toISOString()) => ({
  id: randomUUID(),
  path: filePath,
  size_bytes: 10,
  mtime: null,
  media_info: null,
  discovered_at: createdAt,
  verified_at: null,
  missing_since: null,
  created_at: createdAt,
  updated_at: createdAt,
  device_id: null,
  inode: null,
  link_count: null,
  quick_hash: null,
  import_quality: null,
  post_processing_until: null,
});

async function setEnabled(enabled: boolean): Promise<void> {
  const res = await call(permittedCookie, "PUT", "/adult/settings", { enabled });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-adult-binding-"));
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
  plainCookie = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: PASSWORD },
    })
  );
  const created = await call(plainCookie, "POST", "/admin/users", {
    username: "permitted",
    password: PASSWORD,
    role: "admin",
    adminPassword: PASSWORD,
  });
  expect(created.statusCode, created.body).toBeLessThan(300);
  permittedCookie = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "permitted", password: PASSWORD },
    })
  );
  const grant = await call(plainCookie, "PUT", `/admin/users/${created.json().id}/adult-access`, {
    granted: true,
    adminPassword: PASSWORD,
  });
  expect(grant.statusCode, grant.body).toBe(200);
  await setEnabled(true);

  const scene = await call(permittedCookie, "POST", "/adult/items", {
    kind: "scene",
    title: TITLE,
    releaseDate: "2026-01-15",
  });
  expect(scene.statusCode, scene.body).toBe(201);
  sceneId = scene.json().identityId;
  const movie = await call(permittedCookie, "POST", "/adult/items", {
    kind: "movie",
    title: `${TITLE} Feature`,
    releaseDate: "2026-02-01",
  });
  expect(movie.statusCode, movie.body).toBe(201);
  movieId = movie.json().identityId;
  await db()
    .updateTable("adult_scenes")
    .set({ wanted: 1, last_error: "no release found" })
    .where("identity_id", "=", sceneId)
    .execute();

  adultRoot = runtime.workbench.roots().find((root) => root.id === "library:adult")!.path;
  adultSource = path.join(adultRoot, "Canary Studio", `${TITLE}.mkv`);
  mkdirSync(path.dirname(adultSource), { recursive: true });
  writeFileSync(adultSource, Buffer.from("adult-recovery-bytes"));
  // A tracked adult file nothing references (old enough to be a stale record) and a tracked adult
  // file that vanished: both are findings of the private adult pass only.
  trackedAdultPath = path.join(adultRoot, "Canary Studio", `${TITLE} tracked.mkv`);
  writeFileSync(trackedAdultPath, Buffer.from("tracked-adult-bytes"));
  await db()
    .insertInto("file_assets")
    .values(fileAsset(trackedAdultPath, "2020-01-01T00:00:00.000Z"))
    .execute();
  const vanished = fileAsset(path.join(adultRoot, "Canary Studio", `${TITLE} vanished.mkv`));
  vanishedAdultId = vanished.id;
  await db().insertInto("file_assets").values(vanished).execute();
  // and one untracked movie, the public control
  movieStray = path.join(runtime.libraryRoots.movie, "Stray Movie (2020)", "stray.mkv");
  mkdirSync(path.dirname(movieStray), { recursive: true });
  writeFileSync(movieStray, Buffer.from("movie-stray-bytes"));
  integrityJobId = await runIntegrity();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("adult unregistered-media binding", () => {
  it("keeps the adult root out of the public integrity report, job result and event", async () => {
    const report = (await readSetting("integrity.lastReport"))!;
    const raw = JSON.stringify(report);
    expect(report.unknownFiles).toEqual([movieStray]);
    expect(report).toMatchObject({ markedMissing: 0, inventorySize: 0, filesOnDisk: 1 });
    expect(report).not.toHaveProperty("privateCounts");
    expect(report.staleFileRecords).toEqual({ count: 0, sample: [] });
    expect(raw).not.toContain(adultRoot);
    expect(raw).not.toContain(TITLE);

    const job = await runtime.engine.get(integrityJobId);
    expect(JSON.stringify(job)).not.toContain(adultRoot);
    expect(JSON.stringify(job)).not.toContain(TITLE);

    const event = await db()
      .selectFrom("events")
      .select(["payload", "resource_ref"])
      .where("type", "=", "library.integrity.completed")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(event.payload)).toMatchObject({
      markedMissing: 0,
      unknownFiles: 1,
      collisions: 0,
    });
    expect(event.payload).not.toContain(adultRoot);

    // the private pass: its own report, and the vanished adult file is still marked missing
    const adultReport = (await readSetting("integrity.adultReport"))!;
    expect(adultReport).toMatchObject({
      scannedAt: report.scannedAt,
      filesOnDisk: 2,
      inventorySize: 2,
      markedMissing: 1,
      unknownFiles: [adultSource],
    });
    const vanished = await db()
      .selectFrom("file_assets")
      .select("missing_since")
      .where("id", "=", vanishedAdultId)
      .executeTakeFirstOrThrow();
    expect(vanished.missing_since).not.toBeNull();

    // the Studio summary is public-only for every caller
    for (const cookie of [plainCookie, permittedCookie]) {
      const studio = await call(cookie, "GET", "/library/integrity/report");
      expect(studio.statusCode, studio.body).toBe(200);
      expect(studio.json()).toMatchObject({
        filesOnDisk: 1,
        inventorySize: 0,
        markedMissing: 0,
        unknownFileCount: 1,
        staleFileRecordCount: 0,
      });
    }
    // out of scope: Studio, the event log and the job record show nothing adult
    for (const url of [
      "/events?type=library.integrity.completed",
      "/events",
      `/jobs/${integrityJobId}`,
      "/library/integrity/report",
    ]) {
      const res = await call(plainCookie, "GET", url);
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
      expect(res.body, url).not.toContain(adultRoot);
      expect(res.body, url).not.toContain(TITLE);
      expect(res.body, url).not.toContain("integrity.adultReport");
    }
    const events = await call(plainCookie, "GET", "/events?type=library.integrity.completed");
    expect(events.json().events[0].payload).toMatchObject({ unknownFiles: 1, markedMissing: 0 });
  });

  it("lists the adult finding only inside the privacy scope", async () => {
    const permitted = await call(permittedCookie, "GET", "/workbench/unregistered-media");
    expect(permitted.statusCode, permitted.body).toBe(200);
    const candidate = (
      permitted.json().candidates as {
        id: string;
        domain: string;
        status: string;
        rootId: string;
      }[]
    ).find((item) => item.domain === "adult" && item.status === "available");
    expect(candidate).toMatchObject({ rootId: "library:adult" });
    candidateId = candidate!.id;
    expect(permitted.body).not.toContain(path.dirname(adultSource));

    const movieCandidate = (
      permitted.json().candidates as { id: string; domain: string; status: string }[]
    ).find((item) => item.domain === "movie");
    expect(movieCandidate).toMatchObject({ status: "available" });

    const plain = await call(plainCookie, "GET", "/workbench/unregistered-media");
    expect(plain.statusCode, plain.body).toBe(200);
    // the public candidate keeps its id; the adult one does not exist out of scope
    expect(plain.json().candidates).toEqual([
      expect.objectContaining({ id: movieCandidate!.id, domain: "movie" }),
    ]);
    expect(plain.json().summary).toMatchObject({ observed: 1, available: 1, stale: 0 });
    expect(plain.body).not.toContain(candidateId);
    expect(plain.body).not.toContain("library:adult");
    expect(plain.body).not.toContain(TITLE);

    const preflight = await call(plainCookie, "GET", "/workbench/restore-rebuild/preflight");
    expect(preflight.statusCode, preflight.body).toBe(200);
    expect(preflight.json().categories.reviewOnlyUnregistered).toMatchObject({ stale: 0 });
    expect(preflight.body).not.toContain(candidateId);
    expect(preflight.body).not.toContain("library:adult");
  });

  /** Every candidate route for `id`, with the per-request correlation id stripped. */
  async function candidateRoutes(cookie: string, id: string) {
    const responses = await Promise.all([
      call(cookie, "GET", targetsUrl(id)),
      call(cookie, "POST", bindUrl(id), { targetId: sceneId }),
      call(cookie, "POST", "/workbench/unregistered-media/analyze", { candidateIds: [id] }),
    ]);
    return responses.map((res) => {
      const { correlationId: _correlationId, ...body } = res.json() as Record<string, unknown>;
      return { status: res.statusCode, body };
    });
  }

  it("answers an administrator without the adult permission exactly like an unknown id", async () => {
    // a stale adult finding (rootId/domain null) as well as the current one
    const staleAdult = path.join(adultRoot, "Canary Studio", `${TITLE} gone.mkv`);
    const adultReport = (await readSetting("integrity.adultReport"))!;
    await writeSetting("integrity.adultReport", {
      ...adultReport,
      unknownFiles: [adultSource, staleAdult],
    });
    try {
      const permitted = await call(permittedCookie, "GET", "/workbench/unregistered-media");
      const stale = (
        permitted.json().candidates as { id: string; status: string; rootId: string | null }[]
      ).find((item) => item.status === "stale");
      expect(stale).toMatchObject({ rootId: null });
      const unknown = await candidateRoutes(plainCookie, "unknown-candidate-id");
      expect(unknown.map((res) => res.status)).toEqual([409, 409, 409]);
      for (const id of [candidateId, stale!.id]) {
        const responses = await candidateRoutes(plainCookie, id);
        expect(responses).toEqual(unknown);
        expect(JSON.stringify(responses)).not.toContain(TITLE);
      }
    } finally {
      await writeSetting("integrity.adultReport", adultReport);
    }
  });

  it("answers the permitted user like an unknown id while the domain is disabled", async () => {
    await setEnabled(false);
    try {
      const unknown = await candidateRoutes(permittedCookie, "unknown-candidate-id");
      expect(await candidateRoutes(permittedCookie, candidateId)).toEqual(unknown);
      const listed = await call(permittedCookie, "GET", "/workbench/unregistered-media");
      expect(listed.json().candidates).toEqual([expect.objectContaining({ domain: "movie" })]);
      expect(listed.body).not.toContain(candidateId);
    } finally {
      await setEnabled(true);
    }
  });

  it("offers existing adult items as targets and refuses analysis", async () => {
    const targets = await call(permittedCookie, "GET", targetsUrl(candidateId, "canary"));
    expect(targets.statusCode, targets.body).toBe(200);
    expect(targets.json().domain).toBe("adult");
    const ids = (targets.json().targets as { id: string }[]).map((target) => target.id);
    expect(ids).toEqual(expect.arrayContaining([sceneId, movieId]));
    expect(targets.body).not.toContain(path.dirname(adultSource));

    const analyze = await call(permittedCookie, "POST", "/workbench/unregistered-media/analyze", {
      candidateIds: [candidateId],
    });
    expect(analyze.statusCode, analyze.body).toBe(409);
    expect(analyze.json().message).toMatch(/cannot be analyzed/i);
  });

  it("binds the file to the scene with a private audit trail", async () => {
    const bound = await call(permittedCookie, "POST", bindUrl(candidateId), { targetId: sceneId });
    expect(bound.statusCode, bound.body).toBe(200);
    expect(bound.json()).toMatchObject({
      status: "bound",
      domain: "adult",
      mediaBytesMutated: false,
      replacedMissingAssetId: null,
    });
    const fileAssetId = bound.json().fileAssetId as string;

    const scene = await db()
      .selectFrom("adult_scenes")
      .select(["file_asset_id", "wanted", "last_error"])
      .where("identity_id", "=", sceneId)
      .executeTakeFirstOrThrow();
    expect(scene).toEqual({ file_asset_id: fileAssetId, wanted: 0, last_error: null });

    const event = await db()
      .selectFrom("events")
      .select(["resource_ref", "correlation_id", "payload"])
      .where("type", "=", "workbench.unregistered_media.bound")
      .executeTakeFirstOrThrow();
    expect(event.resource_ref).toBe(`adult-scene:${sceneId}`);
    expect(event.correlation_id).toBeTruthy();
    expect(event.payload).not.toContain(path.dirname(adultSource));
    const privateCorrelation = await db()
      .selectFrom("privacy_correlations")
      .select("scope")
      .where("correlation_id", "=", event.correlation_id!)
      .executeTakeFirst();
    expect(privateCorrelation).toEqual({ scope: "adult" });

    // The shared event log hides the binding from the administrator without the permission.
    const plainEvents = await call(
      plainCookie,
      "GET",
      "/events?type=workbench.unregistered_media.bound"
    );
    expect(plainEvents.statusCode, plainEvents.body).toBe(200);
    expect(plainEvents.body).not.toContain(sceneId);
    const permittedEvents = await call(
      permittedCookie,
      "GET",
      "/events?type=workbench.unregistered_media.bound"
    );
    expect(permittedEvents.body).toContain(sceneId);

    // Restore/Rebuild names the adult binding with the private `adult-<kind>:` ref, so its repair
    // audit is hidden by the same prefix filter.
    await db()
      .updateTable("file_assets")
      .set({ missing_since: new Date().toISOString() })
      .where("id", "=", fileAssetId)
      .execute();
    const repairs = await runtime.workbench.repairCandidates("all", 50);
    const repair = repairs.find((item) => item.fileAssetId === fileAssetId);
    expect(repair?.bindings).toEqual([
      expect.objectContaining({
        domain: "adult",
        resourceRef: `adult-scene:${sceneId}`,
        targetRef: `adult-scene:${sceneId}`,
      }),
    ]);
    await db()
      .updateTable("file_assets")
      .set({ missing_since: null })
      .where("id", "=", fileAssetId)
      .execute();

    // The bound file is no longer offered to anyone.
    const listed = await call(permittedCookie, "GET", "/workbench/unregistered-media");
    expect(
      (listed.json().candidates as { domain: string; status: string }[]).filter(
        (item) => item.domain === "adult" && item.status === "available"
      )
    ).toEqual([]);
  });
});

describe("library integrity with the adult root nested inside the movie root", () => {
  it("drops every finding under the nested adult root from the public report", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-adult-nested-"));
    const ctx = await createSqliteTestDb();
    const movieRoot = path.join(dir, "media", "movies");
    const nestedAdult = path.join(movieRoot, "private");
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const nested = createRuntime(ctx.handle.db, {
      pollMs: 25,
      dataDir: dir,
      appConfig: {
        ...loaded,
        mediaRoots: { ...loaded.mediaRoots, movie: movieRoot, adult: nestedAdult },
      },
    });
    try {
      const adultFile = path.join(nestedAdult, "Nested Studio", "NESTED-CANARY.mkv");
      const adultCollision = path.join(nestedAdult, "Nested Studio", "nested-canary.mkv");
      const movieFile = path.join(movieRoot, "Public Movie (2021)", "public.mkv");
      for (const file of [adultFile, adultCollision, movieFile]) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, Buffer.from(path.basename(file)));
      }
      const jobId = await nested.engine.enqueue("library.integrity", null, {});
      await nested.engine.start();
      for (let i = 0; i < 200; i++) {
        const job = await nested.engine.get(jobId);
        if (job?.status === "succeeded" || job?.status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect((await nested.engine.get(jobId))?.status).toBe("succeeded");
      const read = async (key: string) =>
        JSON.parse(
          (
            await ctx.handle.db
              .selectFrom("app_settings")
              .select("value")
              .where("key", "=", key)
              .executeTakeFirstOrThrow()
          ).value
        ) as Record<string, unknown>;
      const report = await read("integrity.lastReport");
      expect(report).toMatchObject({ filesOnDisk: 1, unknownFiles: [movieFile] });
      // the case-fold collision lives under the adult root (only on case-sensitive filesystems)
      expect(report.caseFoldCollisions).toEqual([]);
      expect(JSON.stringify(report)).not.toContain(nestedAdult);
      const event = await ctx.handle.db
        .selectFrom("events")
        .select("payload")
        .where("type", "=", "library.integrity.completed")
        .executeTakeFirstOrThrow();
      expect(JSON.parse(event.payload)).toMatchObject({ unknownFiles: 1, collisions: 0 });
      const adultReport = await read("integrity.adultReport");
      expect(adultReport.unknownFiles).toEqual(expect.arrayContaining([adultFile]));
    } finally {
      await nested.stop();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
