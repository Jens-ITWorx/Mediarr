import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mediaIntegritySourceSnapshot, type MusicDedupPlanV2 } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { AdultRepository } from "@mediarr/adult";
import { setAdultEnabled } from "./services/adultScope.js";
import { observeFullContentReads } from "../../../packages/storage/src/fsops.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let downloads: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-generic-dedup-"));
  library = path.join(tmp, "library");
  downloads = path.join(tmp, "downloads");
  mkdirSync(library);
  mkdirSync(downloads);
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: tmp,
    libraryRoots: { movie: library, series: library },
    importRoots: [downloads],
  });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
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
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterEach(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedLibrary(file: string): Promise<string> {
  const source = await mediaIntegritySourceSnapshot(file);
  const assetId = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: file,
      size_bytes: source.sizeBytes,
      mtime: source.mtime,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: source.deviceId,
      inode: source.inode,
      link_count: source.linkCount,
      quick_hash: source.quickHash,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await runtime.ownership.ingestLibraryFile(assetId, file, {
    deviceId: source.deviceId,
    inode: source.inode,
    sizeBytes: source.sizeBytes,
    linkCount: source.linkCount,
    mtime: source.mtime,
  });
  return assetId;
}

async function seedPair(
  bytes: string,
  options: { libraryBytes?: string; torrentHash?: string } = {}
) {
  const torrentHash = options.torrentHash ?? "secret-torrent-hash";
  const download = path.join(downloads, "movie.mkv");
  const libraryCopy = path.join(library, "Movie", "movie.mkv");
  mkdirSync(path.dirname(libraryCopy), { recursive: true });
  writeFileSync(download, bytes);
  writeFileSync(libraryCopy, options.libraryBytes ?? bytes);
  const assetId = await seedLibrary(libraryCopy);
  await runtime.ownership.ingestTorrent({
    clientId: "qbit",
    hash: torrentHash,
    name: "private release name",
    savePath: downloads,
    content: [{ relPath: "movie.mkv", absPath: download, sizeBytes: Buffer.byteLength(bytes) }],
  });
  return { assetId, download, libraryCopy, torrentHash };
}

async function candidates() {
  const response = await app.inject({
    method: "GET",
    url: "/api/v1/integrity/duplicate-copies",
    headers: { cookie },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response;
}

async function prepare(candidateId: string) {
  return app.inject({
    method: "POST",
    url: `/api/v1/integrity/duplicate-copies/${candidateId}/remediations`,
    headers: { cookie },
    payload: {},
  });
}

async function setObserve(enabled: boolean) {
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: enabled ? "1" : "0", updated_at: now })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: enabled ? "1" : "0", updated_at: now })
    )
    .execute();
}

describe("generic exact-byte duplicate-copy remediation", () => {
  it("hides adult-associated copy evidence and refuses an old candidate token", async () => {
    const seeded = await seedPair("owned private duplicate bytes");
    const candidate = (await candidates()).json().candidates[0];
    const db = dbCtx.handle.db;
    const id = await new AdultRepository(db).createItem({
      kind: "scene",
      title: "Owned private copy fixture",
    });
    await db
      .updateTable("adult_scenes")
      .set({ file_asset_id: seeded.assetId })
      .where("identity_id", "=", id)
      .execute();
    const hidden = await candidates();
    expect(hidden.json().candidates).toEqual([]);
    expect(hidden.body).not.toContain(seeded.assetId);
    expect((await prepare(candidate.id)).statusCode).toBe(404);
    expect(await db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });
  it("rechecks actual adult permission after final hashing in generic copy execution", async () => {
    const seeded = await seedPair("owned late-private duplicate bytes");
    const db = dbCtx.handle.db;
    const actorId = (await db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
    const id = await new AdultRepository(db).createItem({
      kind: "scene",
      title: "Owned private copy fixture",
    });
    await db
      .updateTable("adult_scenes")
      .set({ file_asset_id: seeded.assetId })
      .where("identity_id", "=", id)
      .execute();
    await db
      .insertInto("user_permissions")
      .values({ user_id: actorId, permission: "adult", granted_by: actorId, granted_at: nowIso() })
      .execute();
    await setAdultEnabled(db, true);
    const candidate = (await candidates()).json().candidates[0];
    const prepared = await prepare(candidate.id);
    expect(prepared.statusCode, prepared.body).toBe(200);
    const originalInode = statSync(seeded.libraryCopy).ino;
    const original = runtime.effectBroker.require.bind(runtime.effectBroker);
    let checks = 0;
    let revocation: Promise<unknown> | undefined;
    const spy = vi.spyOn(runtime.effectBroker, "require").mockImplementation(async (...args) => {
      if (args[1] === "integrity.generic-duplicate-remediation") checks++;
      if (revocation) await revocation;
      return original(...args);
    });
    observeFullContentReads(() => {
      if (checks === 3 && !revocation)
        revocation = db.deleteFrom("user_permissions").where("user_id", "=", actorId).execute();
    });
    try {
      const result = await app.inject({
        method: "POST",
        url: `/api/v1/integrity/duplicate-copy-remediations/${prepared.json().id}/execute`,
        headers: { cookie },
        payload: { revision: prepared.json().revision },
      });
      expect(result.statusCode, result.body).toBe(404);
      expect(revocation).toBeDefined();
      expect(checks).toBe(4);
      expect(statSync(seeded.libraryCopy).ino).toBe(originalInode);
      expect(readFileSync(seeded.libraryCopy, "utf8")).toBe("owned late-private duplicate bytes");
      await db.deleteFrom("adult_scenes").where("file_asset_id", "=", seeded.assetId).execute();
      const historical = await app.inject({ method: "GET", url: "/api/v1/integrity/duplicate-copy-remediations", headers: { cookie } });
      expect(historical.json().remediations).toEqual([]);
      expect((await candidates()).json().candidates).toEqual([]);
      expect((await app.inject({ method: "POST", url: `/api/v1/integrity/duplicate-copy-remediations/${prepared.json().id}/finalize`, headers: { cookie }, payload: { revision: prepared.json().revision } })).statusCode).toBe(404);
    } finally {
      observeFullContentReads();
      spy.mockRestore();
    }
  });
  it("lists only bounded opaque and privacy-safe candidate evidence", async () => {
    const seeded = await seedPair("same generic bytes");
    const response = await candidates();
    const body = response.json<{
      candidates: Array<{
        id: string;
        libraryRootId: string;
        relativePath: string;
        sizeBytes: number;
        ready: boolean;
        blockers: string[];
      }>;
      truncated: boolean;
    }>();

    expect(body.candidates).toHaveLength(1);
    expect(body.candidates[0]).toMatchObject({
      libraryRootId: "library:movie",
      relativePath: "Movie/movie.mkv",
      sizeBytes: Buffer.byteLength("same generic bytes"),
      ready: true,
      blockers: [],
    });
    expect(body.candidates[0]!.id).toMatch(/^[a-f0-9]{64}$/);
    expect(response.body).not.toContain(tmp);
    expect(response.body).not.toContain(seeded.download);
    expect(response.body).not.toContain(seeded.torrentHash);
    expect(response.body).not.toContain("private release name");
  });

  it("recomputes complete hashes and refuses same-name same-size files with different bytes", async () => {
    await seedPair("download bytes A", { libraryBytes: "library- bytes B" });
    const candidate = (await candidates()).json<{ candidates: Array<{ id: string }> }>()
      .candidates[0]!;
    const response = await prepare(candidate.id);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("not byte-identical");
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("allows read-only preparation in Observe but centrally denies execute and finalize", async () => {
    const seeded = await seedPair("observe exact bytes");
    const originalLibraryInode = statSync(seeded.libraryCopy, { bigint: true }).ino;
    const candidate = (await candidates()).json<{ candidates: Array<{ id: string }> }>()
      .candidates[0]!;
    await setObserve(true);
    const prepared = await prepare(candidate.id);
    expect(prepared.statusCode, prepared.body).toBe(200);
    const remediation = prepared.json<{ id: string; revision: string; phase: string }>();
    expect(remediation.phase).toBe("planned");

    const execute = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/duplicate-copy-remediations/${remediation.id}/execute`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(execute.statusCode).toBe(503);
    expect(execute.json().code).toBe("EFFECT_DENIED");
    const finalize = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/duplicate-copy-remediations/${remediation.id}/finalize`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(finalize.statusCode).toBe(503);
    expect(statSync(seeded.libraryCopy, { bigint: true }).ino).toBe(originalLibraryInode);
    expect(readFileSync(seeded.libraryCopy, "utf8")).toBe("observe exact bytes");
  });

  it("journals placement, retains the original backup, checks revisions and finalizes separately", async () => {
    const bytes = "fully reviewed exact generic bytes";
    const seeded = await seedPair(bytes);
    const originalLibraryInode = statSync(seeded.libraryCopy, { bigint: true }).ino;
    const candidate = (await candidates()).json<{ candidates: Array<{ id: string }> }>()
      .candidates[0]!;
    const prepared = await prepare(candidate.id);
    expect(prepared.statusCode, prepared.body).toBe(200);
    const remediation = prepared.json<{ id: string; revision: string }>();

    const stale = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/duplicate-copy-remediations/${remediation.id}/execute`,
      headers: { cookie },
      payload: { revision: "0".repeat(64) },
    });
    expect(stale.statusCode).toBe(409);

    const executed = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/duplicate-copy-remediations/${remediation.id}/execute`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(executed.statusCode, executed.body).toBe(200);
    expect(executed.json()).toMatchObject({
      phase: "placed_backup_retained",
      retainedBytes: Buffer.byteLength(bytes),
      reclaimedBytes: 0,
    });
    expect(statSync(seeded.libraryCopy, { bigint: true }).ino).toBe(
      statSync(seeded.download, { bigint: true }).ino
    );

    const stored = await dbCtx.handle.db
      .selectFrom("import_plans")
      .select("plan")
      .where("id", "=", remediation.id)
      .executeTakeFirstOrThrow();
    const internal = JSON.parse(stored.plan) as MusicDedupPlanV2;
    expect(statSync(internal.backupPath, { bigint: true }).ino).toBe(originalLibraryInode);

    const finalized = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/duplicate-copy-remediations/${remediation.id}/finalize`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(finalized.statusCode, finalized.body).toBe(200);
    expect(finalized.json()).toMatchObject({
      phase: "finalized",
      retainedBytes: 0,
      reclaimedBytes: Buffer.byteLength(bytes),
    });
    expect(() => statSync(internal.backupPath)).toThrow();
  });

  it("redacts filesystem paths from execution conflicts and stored remediation views", async () => {
    const seeded = await seedPair("privacy-safe failure bytes");
    const candidate = (await candidates()).json<{ candidates: Array<{ id: string }> }>()
      .candidates[0]!;
    const prepared = await prepare(candidate.id);
    expect(prepared.statusCode, prepared.body).toBe(200);
    const remediation = prepared.json<{ id: string; revision: string }>();
    unlinkSync(seeded.download);

    const executed = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/duplicate-copy-remediations/${remediation.id}/execute`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(executed.statusCode, executed.body).toBe(409);
    expect(executed.json().message).toBe("Duplicate-copy remediation stopped for operator review.");
    expect(executed.body).not.toContain(tmp);
    expect(executed.body).not.toContain(seeded.download);

    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/integrity/duplicate-copy-remediations",
      headers: { cookie },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().remediations[0].reason).toBe(
      "Duplicate-copy remediation stopped for operator review."
    );
    expect(listed.body).not.toContain(tmp);
    expect(listed.body).not.toContain(seeded.download);
  });

  it("fails closed on unregistered roots, ambiguous owners and post-list identity drift", async () => {
    const seeded = await seedPair("fail closed bytes");
    const first = (await candidates()).json<{
      candidates: Array<{ id: string; ready: boolean }>;
    }>().candidates[0]!;
    const ownership = await runtime.ownership.ownersOfPath(seeded.libraryCopy);
    await dbCtx.handle.db
      .insertInto("ownership_claims")
      .values({
        id: randomUUID(),
        physical_file_id: ownership!.physicalFileId,
        owner_kind: "library",
        owner_ref: randomUUID(),
        path: seeded.libraryCopy,
        active: 1,
        created_at: nowIso(),
        removed_at: null,
      })
      .execute();
    expect((await candidates()).json().candidates[0].ready).toBe(false);
    expect((await prepare(first.id)).statusCode).toBe(409);

    await dbCtx.handle.db
      .deleteFrom("ownership_claims")
      .where("owner_ref", "!=", seeded.assetId)
      .where("owner_kind", "=", "library")
      .execute();
    const originalIdentity = statSync(seeded.libraryCopy);
    renameSync(seeded.libraryCopy, `${seeded.libraryCopy}.before-replacement`);
    writeFileSync(seeded.libraryCopy, "fail closed bytes");
    expect(statSync(seeded.libraryCopy).ino).not.toBe(originalIdentity.ino);
    expect((await prepare(first.id)).statusCode).toBe(409);
  });

  it("marks an unregistered download source and a read-only library root non-executable", async () => {
    const outside = path.join(tmp, "not-registered");
    mkdirSync(outside);
    const download = path.join(outside, "outside.mkv");
    const libraryCopy = path.join(library, "Outside", "outside.mkv");
    mkdirSync(path.dirname(libraryCopy), { recursive: true });
    writeFileSync(download, "root proof bytes");
    writeFileSync(libraryCopy, "root proof bytes");
    await seedLibrary(libraryCopy);
    await runtime.ownership.ingestTorrent({
      clientId: "qbit",
      hash: "outside-root-secret",
      name: "outside",
      content: [
        {
          relPath: "outside.mkv",
          absPath: download,
          sizeBytes: Buffer.byteLength("root proof bytes"),
        },
      ],
    });

    const unregistered = await candidates();
    expect(unregistered.json().candidates[0]).toMatchObject({
      ready: false,
      blockers: expect.arrayContaining(["download-root-unavailable"]),
    });
    expect(unregistered.body).not.toContain(outside);
    expect((await prepare(unregistered.json().candidates[0].id)).statusCode).toBe(409);

    await dbCtx.handle.db
      .updateTable("ownership_claims")
      .set({ active: 0, removed_at: nowIso() })
      .where("owner_kind", "=", "torrent")
      .execute();
    const seeded = await seedPair("read only bytes", { torrentHash: "read-only-secret" });
    void seeded;
    const libraryRoot = runtime.workbench.roots().find((root) => root.id === "library:movie")!;
    libraryRoot.writable = false;
    const readOnly = await candidates();
    expect(readOnly.json().candidates[0]).toMatchObject({
      ready: false,
      blockers: expect.arrayContaining(["library-root-read-only"]),
    });
    expect((await prepare(readOnly.json().candidates[0].id)).statusCode).toBe(409);
  });

  it("refuses a library path that traverses a symbolic-link directory without exposing roots", async () => {
    const realDirectory = path.join(library, "Real");
    const aliasDirectory = path.join(library, "Alias");
    mkdirSync(realDirectory);
    symlinkSync(realDirectory, aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    const libraryCopy = path.join(aliasDirectory, "linked.mkv");
    const download = path.join(downloads, "linked.mkv");
    writeFileSync(libraryCopy, "symlink traversal bytes");
    writeFileSync(download, "symlink traversal bytes");
    await seedLibrary(libraryCopy);
    await runtime.ownership.ingestTorrent({
      clientId: "qbit",
      hash: "symlink-root-secret",
      name: "symlink fixture",
      savePath: downloads,
      content: [
        {
          relPath: "linked.mkv",
          absPath: download,
          sizeBytes: Buffer.byteLength("symlink traversal bytes"),
        },
      ],
    });

    const response = await candidates();
    expect(response.json().candidates[0]).toMatchObject({
      ready: false,
      blockers: expect.arrayContaining(["library-symlink-path"]),
    });
    expect(response.body).not.toContain(tmp);
    expect(response.body).not.toContain(download);
    const denied = await prepare(response.json().candidates[0].id);
    expect(denied.statusCode, denied.body).toBe(409);
    expect(denied.body).not.toContain(tmp);
    expect(denied.body).not.toContain("symlink-root-secret");
  });
});
