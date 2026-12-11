import { mkdtempSync, mkdirSync, rmSync, writeFileSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/**
 * M29 runtime composition: reconcile two cross-seeded torrents (real hardlinked files) + a library
 * file, then prove the ownership-aware deletion plan preserves bytes still needed by another owner —
 * through the wired API + the durable reconcile job, on the real filesystem.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

async function api(method: string, url: string, body?: unknown) {
  return app.inject({ method: method as "GET", url: `/api/v1${url}`, headers: { cookie }, ...(body ? { payload: body as object } : {}) });
}
async function waitJob(jobId: string): Promise<string> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db.selectFrom("jobs").select(["status"]).where("id", "=", jobId).executeTakeFirst();
    if (row && (row.status === "succeeded" || row.status === "failed")) return row.status;
    await new Promise((r) => setTimeout(r, 40));
  }
  return "timeout";
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-own-e2e-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  // S10 fixture: the adult library root nests inside the managed movie root.
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: {
      allowPrivateHosts: [],
      mediaRoots: { movie: path.join(tmp, "movies"), adult: path.join(tmp, "movies", "private") },
    },
  });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("ownership graph: cross-seed + library, deletion preserves shared bytes", () => {
  it("reconciles two cross-seeded torrents + a library hardlink and plans a safe deletion", async () => {
    // real hardlinks: three paths, one inode
    mkdirSync(path.join(tmp, "dl", "a"), { recursive: true });
    mkdirSync(path.join(tmp, "dl", "b"), { recursive: true });
    mkdirSync(path.join(tmp, "lib"), { recursive: true });
    const a = path.join(tmp, "dl", "a", "movie.mkv");
    const b = path.join(tmp, "dl", "b", "movie.mkv");
    const lib = path.join(tmp, "lib", "movie.mkv");
    writeFileSync(a, Buffer.from("real-movie-bytes"));
    linkSync(a, b);
    linkSync(a, lib);

    const torrents = [
      { clientId: "qbit", hash: "A", name: "Movie A", content: [{ relPath: "movie.mkv", absPath: a, sizeBytes: 16 }] },
      { clientId: "qbit", hash: "B", name: "Movie B", content: [{ relPath: "movie.mkv", absPath: b, sizeBytes: 16 }] },
    ];
    const rec = await api("POST", "/ownership/reconcile", { torrents });
    expect(rec.statusCode).toBe(202);
    expect(await waitJob(rec.json().jobId)).toBe("succeeded");

    // the library file shares the same inode
    await runtime.ownership.ingestLibraryFile("fa1", lib);

    // removing torrent A: B and the library still own the bytes → registration-only, safe
    const plan = (await api("POST", "/ownership/plan-deletion", { ownerKind: "torrent", ownerRef: "qbit:A" })).json() as { action: string; safe: boolean; items: { otherOwners: unknown[] }[] };
    expect(plan.action).toBe("remove-registration-only");
    expect(plan.safe).toBe(true);
    expect(plan.items[0]!.otherOwners.length).toBeGreaterThanOrEqual(2);

    // findings: no broken hardlink here (all share one inode)
    const findings = (await api("POST", "/ownership/findings", { roots: [] })).json() as { brokenHardlinks: unknown[] };
    expect(findings.brokenHardlinks).toHaveLength(0);
  });

  it("R12: findings refuses to scan a root outside Mediarr's managed library roots", async () => {
    // an arbitrary filesystem path is not a managed library root → rejected, never walked
    const res = await api("POST", "/ownership/findings", { roots: ["/etc"] });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("managed library roots");
  });

  it("S10: withholds adult-private orphans from a caller outside the adult scope", async () => {
    const movies = path.join(tmp, "movies");
    mkdirSync(path.join(movies, "private"), { recursive: true });
    const plain = path.join(movies, "plain-orphan.mkv");
    const underAdultRoot = path.join(movies, "private", "adult-orphan.mkv");
    const adultClaimed = path.join(movies, "formerly-adult.mkv");
    for (const file of [plain, underAdultRoot, adultClaimed]) writeFileSync(file, Buffer.from(file));
    // an inactive claim by an adult ref records the path without making the file owned
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("physical_files")
      .values({ id: "pf-adult-history", device_id: "0", inode: "s10", size_bytes: 1, link_count: 1, sample_hash: null, first_seen_at: now, last_seen_at: now })
      .execute();
    await dbCtx.handle.db
      .insertInto("ownership_claims")
      .values({ id: "claim-adult-history", physical_file_id: "pf-adult-history", owner_kind: "library", owner_ref: "adult-scene:s10", path: adultClaimed, active: 0, created_at: now, removed_at: now })
      .execute();

    // S13: the orphan walk runs as a bounded background job; the route returns its last result.
    const queued = await api("POST", "/ownership/findings", { roots: [movies] });
    expect(queued.statusCode).toBe(200);
    const scan = (queued.json() as { orphanScan: { status: string; jobId: string } }).orphanScan;
    expect(scan.status).toBe("queued");
    await runtime.engine.start();
    try {
      await expect
        .poll(async () => (await runtime.engine.get(scan.jobId))?.status, { timeout: 15000 })
        .toBe("succeeded");
    } finally {
      await runtime.engine.stop();
    }
    const res = await api("POST", "/ownership/findings", { roots: [movies] });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { orphanScan: { complete: boolean } }).orphanScan.complete).toBe(true);
    const orphans = (res.json() as { orphans: { path: string }[] }).orphans.map((o) => o.path);
    expect(orphans).toContain(plain);
    expect(orphans).not.toContain(underAdultRoot);
    expect(orphans).not.toContain(adultClaimed);
    expect(res.body).not.toContain("adult-orphan");
    expect(res.body).not.toContain("formerly-adult");
  });

  it("R12: a full snapshot reconcile requires clientId", async () => {
    const res = await api("POST", "/ownership/reconcile", { torrents: [], full: true });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("clientId");
  });

  it("R08: keeps earlier orphan findings and unavailable paths when a capped scan resumes", async () => {
    const root = path.join(tmp, "movies", "orphan-pagination");
    const first = path.join(root, "orphan-a.mkv");
    const second = path.join(root, "orphan-z.mkv");
    const unavailable = path.join(root, "missing-root");
    mkdirSync(root, { recursive: true });
    for (const file of [first, second]) writeFileSync(file, "orphan");
    const scanOrphans = runtime.ownership.scanOrphans.bind(runtime.ownership);
    const scan = vi.spyOn(runtime.ownership, "scanOrphans")
      .mockImplementation((roots, options) => scanOrphans(roots, { ...options, maxFiles: 1 }));
    const poll = () => api("POST", "/ownership/findings", { roots: [root, unavailable] });
    await runtime.engine.start();
    try {
      const start = (await poll()).json();
      expect(await waitJob(start.orphanScan.jobId)).toBe("succeeded");
      const page = (await poll()).json();
      expect(page.orphanScan).toMatchObject({ complete: false, examined: 1, unavailableCount: 0 });
      expect(page.orphans.map((orphan: { path: string }) => orphan.path)).toEqual([first]);
      expect(page.orphanScan.jobId).not.toBe(start.orphanScan.jobId);
      expect(await waitJob(page.orphanScan.jobId)).toBe("succeeded");
      const result = (await poll()).json();
      expect(result.orphanScan).toMatchObject({
        status: "idle", jobId: null, complete: false, examined: 2, unavailableCount: 1,
        unavailablePaths: [{ path: unavailable, operation: "list-directory", reason: "missing" }],
      });
      expect(result.orphans.map((orphan: { path: string }) => orphan.path)).toEqual([first, second]);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.engine.stop();
      scan.mockRestore();
    }
  });

  it("re-verify (adversarial): ownership routes enforce authn AND admin authz", async () => {
    // (1) unauthenticated (no session cookie) → 401 on both the mutating reconcile and the findings scan
    const noAuthReconcile = await app.inject({ method: "POST", url: "/api/v1/ownership/reconcile", payload: { torrents: [] } });
    expect(noAuthReconcile.statusCode).toBe(401);
    const noAuthFindings = await app.inject({ method: "POST", url: "/api/v1/ownership/findings", payload: { roots: [] } });
    expect(noAuthFindings.statusCode).toBe(401);

    // (2) an authenticated NON-admin ("user" role) is still forbidden — requireAdmin gates ownership
    await createUser(dbCtx.handle.db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "viewer", password: "correct-horse-viewer" } });
    expect(login.statusCode).toBe(200);
    const viewerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const viewerReconcile = await app.inject({ method: "POST", url: "/api/v1/ownership/reconcile", headers: { cookie: viewerCookie }, payload: { torrents: [] } });
    expect(viewerReconcile.statusCode).toBe(403);
    const viewerFindings = await app.inject({ method: "POST", url: "/api/v1/ownership/findings", headers: { cookie: viewerCookie }, payload: { roots: [] } });
    expect(viewerFindings.statusCode).toBe(403);

    // (3) the admin cookie still works (control) — proves the 401/403 above are authz, not a broken route
    const adminOk = await api("POST", "/ownership/findings", { roots: [] });
    expect(adminOk.statusCode).toBe(200);
    expect(adminOk.json()).toMatchObject({ unregisteredTorrents: [], missingDataTorrents: [] });
    // the DB-only torrent findings (TODO 128) are admin-only as well
    const viewerTorrents = await app.inject({ method: "GET", url: "/api/v1/ownership/torrent-findings", headers: { cookie: viewerCookie } });
    expect(viewerTorrents.statusCode).toBe(403);
    const torrents = await api("GET", "/ownership/torrent-findings");
    expect(torrents.statusCode).toBe(200);
    expect(torrents.json()).toMatchObject({ brokenHardlinks: expect.any(Array), unregisteredTorrents: [], missingDataTorrents: [] });
  });
});
