import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  ArchiveSafetyError,
  ImportExecutor,
  planImport,
  quickHash,
  RecycleBin,
  reconcileImportedFiles,
  RemotePathMapper,
  containExistingPath,
  SimulatedCrashError,
  classifySidecar,
  extractZip,
  partialPathFor,
  statIdentity,
  lstatSourceIdentity,
  sourceContentSnapshot,
  probeDirectory,
} from "./index.js";
import { verifiedMove } from "./fsops.js";
import { testWriteAuthorizer } from "./testing.js";

// test-only FILESYSTEM_DESTRUCTIVE capability — production code obtains this only from the EffectBroker
const RECYCLE_CAP = await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.recycle", "normal");

let tmp: string;
let dbCtx: TestDbContext;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-storage-"));
  dbCtx = await createSqliteTestDb();
});

afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function makeSource(name: string, content = `payload-${name}-${"x".repeat(5000)}`): Promise<string> {
  const dir = path.join(tmp, "downloads", "release");
  await fsp.mkdir(dir, { recursive: true });
  const p = path.join(dir, name);
  await fsp.writeFile(p, content);
  return p;
}

const POLICY = { preferHardlink: true, allowReflink: false, allowMove: true };

describe("V3-C1: the journal executor requires a FILESYSTEM_WRITE capability", () => {
  it("fails closed (no filesystem mutation) when the write authorizer denies", async () => {
    const source = await makeSource("denied.mkv");
    const target = path.join(tmp, "library", "denied.mkv");
    const plan = await planImport({ files: [{ sourcePath: source, targetPath: target, role: "media" }], policy: POLICY, preserveSource: true });
    // an authorizer that denies (as the broker would under deny-all) → the plan fails closed
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: async () => null });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("failed");
    expect(report.reason).toBe("filesystem_write_denied");
    // NOTHING was placed — the library is untouched
    await expect(fsp.stat(target)).rejects.toThrow();
    await expect(fsp.stat(source)).resolves.toBeTruthy(); // source intact
  });
});

describe("import strategies through the journal", () => {
  it("hardlink import: target shares inode, source keeps seeding", async () => {
    const source = await makeSource("Movie.2020.1080p.mkv");
    const target = path.join(tmp, "library", "Movie (2020)", "Movie (2020).mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: POLICY,
      preserveSource: true,
    });
    expect(plan.files[0]!.strategy).toBe("hardlink");
    expect(plan.requiredBytes).toBe(0); // hardlink consumes no new space

    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("completed");

    const [s, t] = await Promise.all([statIdentity(source), statIdentity(target)]);
    expect(t.inode).toBe(s.inode);
    expect(t.linkCount).toBeGreaterThanOrEqual(2);
    expect(await fsp.readFile(source, "utf8")).toBe(await fsp.readFile(target, "utf8")); // source intact
  });

  it("copy import: copy → verify → place → verify, source preserved", async () => {
    const source = await makeSource("Show.S01E01.mkv");
    const target = path.join(tmp, "library", "Show", "Season 01", "Show - S01E01.mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { ...POLICY, preferHardlink: false },
      preserveSource: true,
    });
    expect(plan.files[0]!.strategy).toBe("copy");
    expect(plan.requiredBytes).toBeGreaterThan(0);

    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("completed");
    expect(await quickHash(target)).toBe(await quickHash(source));
    await expect(fsp.stat(partialPathFor(target))).rejects.toThrow(); // no partial left behind
    await expect(fsp.stat(source)).resolves.toBeTruthy();
  });

  it("same-device move: source is renamed into place and gone afterwards", async () => {
    const source = await makeSource("book.epub");
    const expectedHash = await quickHash(source);
    const target = path.join(tmp, "library", "Books", "book.epub");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    expect(plan.files[0]!.strategy).toBe("move");

    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(await quickHash(target)).toBe(expectedHash);
    await expect(fsp.stat(source)).rejects.toThrow();
  });
});

describe("crash/restart recovery (journal resume)", () => {
  async function copyPlan(preserve = true) {
    const source = await makeSource("Crash.Movie.mkv");
    const target = path.join(tmp, "library", "Crash Movie", "Crash Movie.mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { ...POLICY, preferHardlink: false },
      preserveSource: preserve,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    return { plan, source, target };
  }

  // Step layout for a copy plan: 0=mkdir 1=copy 2=verify(partial) 3=place 4=verify(target)
  it.each([
    ["crash after copy executed, before journal mark", 1, "after-execute"],
    ["crash after copy marked done", 1, "after-mark"],
    ["crash after place executed, before journal mark", 3, "after-execute"],
    ["crash after final verify marked", 4, "after-mark"],
  ] as const)("%s → fresh executor resumes to completion", async (_label, stepIndex, when) => {
    const { plan, source, target } = await copyPlan();
    const crashing = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer(),  failpoint: { stepIndex, when } });
    await expect(crashing.execute(plan.id)).rejects.toThrow(SimulatedCrashError);

    // fresh process: no shared in-memory state
    const resumed = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    const report = await resumed.execute(plan.id);
    expect(report.status).toBe("completed");
    expect(await quickHash(target)).toBe(await quickHash(source));
    await expect(fsp.stat(partialPathFor(target))).rejects.toThrow();
  });

  it("mid-copy crash leaves an untrusted partial that resume deletes and redoes", async () => {
    const { plan, source, target } = await copyPlan();
    // simulate a torn copy: journal says copy in_progress, partial contains garbage
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(partialPathFor(target), "torn garbage");
    await dbCtx.handle.db
      .updateTable("file_operations")
      .set({ state: "in_progress", attempt: 1 })
      .where("plan_id", "=", plan.id)
      .where("step_index", "in", [0, 1])
      .execute();
    await dbCtx.handle.db
      .updateTable("file_operations")
      .set({ state: "done" })
      .where("plan_id", "=", plan.id)
      .where("step_index", "=", 0)
      .execute();

    const resumed = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    const report = await resumed.execute(plan.id);
    expect(report.status).toBe("completed");
    expect(await quickHash(target)).toBe(await quickHash(source));
  });

  it("re-executing a completed plan is a no-op (duplicate completion event)", async () => {
    const { plan, target } = await copyPlan();
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    expect((await executor.execute(plan.id)).status).toBe("completed");
    const before = await statIdentity(target);
    expect((await executor.execute(plan.id)).status).toBe("completed"); // replayed event
    const after = await statIdentity(target);
    expect(after.mtime).toBe(before.mtime);
  });

  it("move: crash after place+verify but before source unlink → resume unlinks safely", async () => {
    const source = await makeSource("moved.epub");
    const hash = await quickHash(source);
    const target = path.join(tmp, "library", "moved.epub");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    // Force the cross-device pipeline (copy→verify→place→verify→unlink) to expose the
    // unlink step, regardless of actual devices.
    plan.files[0]!.crossDevice = true;
    const executor0 = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor0.createPlan(plan);

    // steps: 0 mkdir, 1 copy, 2 verify, 3 place, 4 verify, 5 unlink — crash before unlink marks
    const crashing = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer(), 
      failpoint: { stepIndex: 4, when: "after-mark" },
    });
    await expect(crashing.execute(plan.id)).rejects.toThrow(SimulatedCrashError);
    await expect(fsp.stat(source)).resolves.toBeTruthy(); // source still there

    const resumed = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    expect((await resumed.execute(plan.id)).status).toBe("completed");
    await expect(fsp.stat(source)).rejects.toThrow(); // unlinked only after verified target
    expect(await quickHash(target)).toBe(hash);
  });

  it("unlink refuses when the verified target has vanished (fail closed)", async () => {
    const source = await makeSource("precious.epub");
    const target = path.join(tmp, "library", "precious.epub");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    plan.files[0]!.crossDevice = true;
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer(), 
      failpoint: { stepIndex: 4, when: "after-mark" },
    });
    await executor.createPlan(plan);
    await expect(executor.execute(plan.id)).rejects.toThrow(SimulatedCrashError);

    await fsp.rm(target); // someone deletes the placed target while we were "down"

    const resumed = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    const report = await resumed.execute(plan.id);
    expect(report.status).toBe("needs_review");
    await expect(fsp.stat(source)).resolves.toBeTruthy(); // source NEVER deleted
  });

  it("foreign file at hardlink target → needs_review, nothing overwritten", async () => {
    const source = await makeSource("linked.mkv");
    const target = path.join(tmp, "library", "linked.mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: POLICY,
      preserveSource: true,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    // an unrelated file appears at the target between planning and execution
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, "someone else's file");
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(await fsp.readFile(target, "utf8")).toBe("someone else's file");
  });
});

describe("collisions and space", () => {
  it("detects exact/case-fold collisions and refuses to execute", async () => {
    const source = await makeSource("New.Movie.mkv");
    const libDir = path.join(tmp, "library", "Movie (2020)");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.writeFile(path.join(libDir, "MOVIE (2020).MKV"), "existing");

    const plan = await planImport({
      files: [
        { sourcePath: source, targetPath: path.join(libDir, "Movie (2020).mkv"), role: "media" },
      ],
      policy: POLICY,
      preserveSource: true,
    });
    expect(plan.collisions.length).toBeGreaterThan(0);
    expect(["exact", "casefold"]).toContain(plan.collisions[0]!.kind);

    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(await fsp.readFile(path.join(libDir, "MOVIE (2020).MKV"), "utf8")).toBe("existing");
  });

  it("detects case-fold collisions between two files inside one plan", async () => {
    const a = await makeSource("Episode.mkv");
    const b = await makeSource("EPISODE.MKV", "different content here to differ");
    const lib = path.join(tmp, "library", "S1");
    const plan = await planImport({
      files: [
        { sourcePath: a, targetPath: path.join(lib, "Episode.mkv"), role: "media" },
        { sourcePath: b, targetPath: path.join(lib, "EPISODE.MKV"), role: "media" },
      ],
      policy: POLICY,
      preserveSource: true,
    });
    expect(plan.collisions.some((c) => c.kind === "in-plan-casefold")).toBe(true);
  });

  it("fails closed when concurrent reservations oversubscribe the volume", async () => {
    const source = await makeSource("big.mkv", "y".repeat(3 * 1024 * 1024));
    const target = path.join(tmp, "library", "big.mkv");

    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { ...POLICY, preferHardlink: false },
      preserveSource: true,
    });
    // Another import already holds a reservation LARGER THAN THE VOLUME on the same root. The sum
    // of active reservations exceeds free space regardless of the real disk's current free bytes,
    // so the new import must fail closed. (Deterministic: the earlier version reserved only a few
    // MB and set minFreeBytes from the volume's plan-time free space, which made the outcome depend
    // on the shared test volume's free bytes staying stable — it swings by hundreds of MB under the
    // full parallel lane, flipping the check. The product logic in ImportExecutor.#reserveSpace is
    // correct; only the test's margin was fragile.)
    await dbCtx.handle.db
      .insertInto("space_reservations")
      .values({
        id: randomUUID(),
        plan_id: randomUUID(),
        device_id: plan.volumeReservations[0]?.deviceId ?? "", // V3-H11: capacity is keyed per device
        volume_root: plan.targetVolumeRoot,
        bytes: 1024 ** 5, // 1 PB — larger than any test volume, so oversubscription is guaranteed
        created_at: new Date().toISOString(),
        released_at: null,
      })
      .execute();

    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("failed");
    expect(report.reason).toContain("space");
    await expect(fsp.stat(target)).rejects.toThrow(); // nothing was written
  });
});

describe("inventory reconciliation", () => {
  it("records device/inode/link identity for imported files", async () => {
    const source = await makeSource("inv.mkv");
    const target = path.join(tmp, "library", "inv.mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: POLICY,
      preserveSource: true,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");

    const reconciled = await reconcileImportedFiles(dbCtx.handle.db, plan.id);
    expect(reconciled).toHaveLength(1);
    const asset = await dbCtx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .where("path", "=", target)
      .executeTakeFirstOrThrow();
    expect(asset.inode).toBeTruthy();
    expect(asset.link_count).toBeGreaterThanOrEqual(2); // hardlinked: source + target
    expect(asset.device_id).toBeTruthy();
    const raw = JSON.stringify({ documentFacts: { version: 1,
      binding: { id: asset.id, editionId: "edition", format: "epub", path: asset.path, deviceId: asset.device_id, inode: asset.inode, sizeBytes: asset.size_bytes, mtime: asset.mtime },
      source: { dev: asset.device_id, ino: asset.inode, size: String(asset.size_bytes), mtimeNs: "1", ctimeNs: "1" }, facts: { status: "verified", format: "epub" } } });
    await dbCtx.handle.db.updateTable("file_assets").set({ media_info: raw }).where("id", "=", asset.id).execute();
    await reconcileImportedFiles(dbCtx.handle.db, plan.id);
    expect((await dbCtx.handle.db.selectFrom("file_assets").select("media_info").where("id", "=", asset.id).executeTakeFirstOrThrow()).media_info).toBe(raw);
    await fsp.unlink(target);
    await fsp.writeFile(target, "replacement target bytes");
    await reconcileImportedFiles(dbCtx.handle.db, plan.id);
    expect((await dbCtx.handle.db.selectFrom("file_assets").select("media_info").where("id", "=", asset.id).executeTakeFirstOrThrow()).media_info).toBeNull();
    await dbCtx.handle.db.updateTable("file_assets").set({ inode: "old-inode", media_info: "{}" }).where("id", "=", asset.id).execute();
    await reconcileImportedFiles(dbCtx.handle.db, plan.id);
    expect((await dbCtx.handle.db.selectFrom("file_assets").select("media_info").where("id", "=", asset.id).executeTakeFirstOrThrow()).media_info).toBe("{}");
  });
});

describe("sidecar classification", () => {
  it("types subtitles with language/forced/SDH flags", () => {
    expect(classifySidecar("Movie (2020).en.forced.srt")).toEqual({
      kind: "subtitle",
      language: "en",
      forced: true,
      hearingImpaired: false,
    });
    expect(classifySidecar("Movie.pt-br.sdh.ass").language).toBe("pt-br");
    expect(classifySidecar("Movie.pt-br.sdh.ass").hearingImpaired).toBe(true);
  });

  it("types nfo/artwork/cue/sample/trailer and preserves unknown", () => {
    expect(classifySidecar("movie.nfo").kind).toBe("nfo");
    expect(classifySidecar("poster.jpg").kind).toBe("artwork");
    expect(classifySidecar("fanart.png").kind).toBe("artwork");
    expect(classifySidecar("album.cue").kind).toBe("cue");
    expect(classifySidecar("Movie.Sample.mkv").kind).toBe("sample");
    expect(classifySidecar("Movie-trailer.mp4").kind).toBe("trailer");
    expect(classifySidecar("random-notes.txt").kind).toBe("unknown"); // preserved, never dropped
  });

  it("keeps unknown sidecars in the plan as typed entries", async () => {
    const media = await makeSource("Show.S01E01.mkv");
    const note = await makeSource("release-notes.txt", "keep me");
    const lib = path.join(tmp, "library", "Show");
    const plan = await planImport({
      files: [
        { sourcePath: media, targetPath: path.join(lib, "Show - S01E01.mkv"), role: "media" },
        { sourcePath: note, targetPath: path.join(lib, "release-notes.txt") },
      ],
      policy: POLICY,
      preserveSource: true,
    });
    expect(plan.files[1]!.role).toBe("unknown");
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(await fsp.readFile(path.join(lib, "release-notes.txt"), "utf8")).toBe("keep me");
  });
});

describe("remote path mapping", () => {
  it("maps Unix and drive root prefixes without losing their first child or weakening containment", () => {
    const unix = new RemotePathMapper([{ remotePrefix: "/", localPrefix: "/mnt/downloads" }]);
    expect(unix.toLocal("/Movie/file.mkv")).toBe("/mnt/downloads/Movie/file.mkv");
    expect(unix.toLocal("/../secret")).toBeNull();
    const drive = new RemotePathMapper([{ remotePrefix: "D:\\", localPrefix: "C:\\Downloads\\" }]);
    expect(drive.toLocal("d:\\Movie\\file.mkv")).toBe("C:/Downloads/Movie/file.mkv");
    expect(drive.toLocal("D:\\..\\secret")).toBeNull();
    expect(new RemotePathMapper([{ remotePrefix: "/", localPrefix: "/" }]).toLocal("/file.mkv")).toBe("/file.mkv");
  });
  it("refuses a symlink source at the global import-plan boundary", async (context) => {
    const outside = path.join(tmp, "outside-source.mkv");
    const link = path.join(tmp, "linked-source.mkv");
    await fsp.writeFile(outside, "secret media");
    try {
      await fsp.symlink(outside, link, "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        context.skip();
        return;
      }
      throw error;
    }
    await expect(planImport({
      files: [{ sourcePath: link, targetPath: path.join(tmp, "library", "linked.mkv"), role: "media" }],
      policy: POLICY,
      preserveSource: true,
    })).rejects.toThrow(/regular file/);
  });

  it("maps longest prefix first and normalizes separators", () => {
    const mapper = new RemotePathMapper([
      { remotePrefix: "/downloads", localPrefix: "/data/downloads" },
      { remotePrefix: "/downloads/special", localPrefix: "/data/special" },
      { remotePrefix: "C:\\Torrents", localPrefix: "/data/torrents" },
    ]);
    expect(mapper.toLocal("/downloads/movie/file.mkv")).toBe("/data/downloads/movie/file.mkv");
    expect(mapper.toLocal("/downloads/special/x.mkv")).toBe("/data/special/x.mkv");
    expect(mapper.toLocal("C:\\Torrents\\file.mkv")).toBe("/data/torrents/file.mkv");
    expect(mapper.toLocal("/elsewhere/file.mkv")).toBeNull();
  });

  it("rejects traversal and sibling-prefix confusion", () => {
    const mapper = new RemotePathMapper([
      { remotePrefix: "/downloads", localPrefix: "/data/downloads" },
    ]);
    expect(mapper.toLocal("/downloads/../secrets/file.mkv")).toBeNull();
    expect(mapper.toLocal("/downloads/./movie/file.mkv")).toBeNull();
    expect(mapper.toLocal("/downloads-evil/movie/file.mkv")).toBeNull();
  });

  it("returns the canonical registered root and rejects candidates outside it", async () => {
    const root = path.join(tmp, "downloads");
    const inside = path.join(root, "release", "movie.mkv");
    const outside = path.join(tmp, "outside.mkv");
    await fsp.mkdir(path.dirname(inside), { recursive: true });
    await fsp.writeFile(inside, "movie");
    await fsp.writeFile(outside, "secret");
    const mapper = new RemotePathMapper([{ remotePrefix: "/remote", localPrefix: root }]);

    await expect(mapper.resolveContained("/remote/release/movie.mkv")).resolves.toEqual({
      path: await fsp.realpath(inside),
      root: await fsp.realpath(root),
    });
    await expect(containExistingPath(root, outside)).resolves.toBeNull();
    await expect(mapper.resolveContained("/remote/missing.mkv")).resolves.toBeNull();
  });
});

describe("recycle bin", () => {
  it("refuses a recycle destination created after its initial occupancy check", async () => {
    const file = await makeSource("occupied-late.mkv", "AAAA");
    const target = path.join(tmp, "late-target.mkv");
    const expectedSource = await lstatSourceIdentity(file);
    await expect(verifiedMove(file, target, {
      expectedSource,
      beforeReserve: async () => { await fsp.writeFile(target, "other bytes"); },
    })).rejects.toThrow();
    expect(await fsp.readFile(file, "utf8")).toBe("AAAA");
    expect(await fsp.readFile(target, "utf8")).toBe("other bytes");
  });

  it("preserves a destination created at the atomic move boundary", async () => {
    const file = await makeSource("target-at-move.mkv", "AAAA");
    const target = path.join(tmp, "target-at-move-recycled.mkv");
    const expectedSource = await lstatSourceIdentity(file);
    await expect(verifiedMove(file, target, {
      expectedSource,
      beforeRename: async () => { await fsp.writeFile(target, "concurrent destination"); },
    })).rejects.toThrow();
    expect(await fsp.readFile(file, "utf8")).toBe("AAAA");
    expect(await fsp.readFile(target, "utf8")).toBe("concurrent destination");
  });

  it("quarantines B when the source path changes at the atomic move boundary", async () => {
    const file = await makeSource("rename-boundary.mkv", "AAAA");
    const target = path.join(tmp, "recycled-A.mkv");
    const parked = path.join(tmp, "parked-A.mkv");
    const expectedSource = await lstatSourceIdentity(file);
    await expect(verifiedMove(file, target, {
      expectedSource,
      beforeRename: async () => {
        await fsp.rename(file, parked);
        await fsp.writeFile(file, "BBBB");
      },
    })).rejects.toThrow("source changed at rename");
    await expect(fsp.stat(file)).rejects.toThrow();
    expect(await fsp.readFile(parked, "utf8")).toBe("AAAA");
    expect(await fsp.readFile(target, "utf8")).toBe("BBBB");
  });

  it("marks a wrong-source move for review without issuing a recycle receipt", async () => {
    const file = await makeSource("intent-swap.mkv", "AAAA");
    const parked = path.join(tmp, "parked-intent-A.mkv");
    const expectedSource = await lstatSourceIdentity(file);
    const sha256 = (await sourceContentSnapshot(file, expectedSource)).sha256;
    const intentId = randomUUID();
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"), 14,
      (source, target, options) => verifiedMove(source, target, {
        ...options,
        beforeRename: async () => {
          await fsp.rename(file, parked);
          await fsp.writeFile(file, "BBBB");
        },
      }));
    await expect(bin.recycleFile(RECYCLE_CAP, file, "reviewed", {
      intentId, expectedSource, sha256,
    })).rejects.toThrow("source changed at rename");
    const intent = await dbCtx.handle.db.selectFrom("recycle_intents").selectAll()
      .where("id", "=", intentId).executeTakeFirstOrThrow();
    expect(intent.state).toBe("needs_review");
    expect(await fsp.readFile(parked, "utf8")).toBe("AAAA");
    expect(await fsp.readFile(intent.recycle_path, "utf8")).toBe("BBBB");
    expect(await bin.recoverIntent(intentId)).toBeNull();
    expect(await dbCtx.handle.db.selectFrom("recycle_items").select("id")
      .where("id", "=", intentId).executeTakeFirst()).toBeUndefined();
  });

  it("marks an in-place rewrite at the move boundary for review", async () => {
    const file = await makeSource("intent-rewrite.mkv", "AAAA");
    const expectedSource = await lstatSourceIdentity(file);
    const sha256 = (await sourceContentSnapshot(file, expectedSource)).sha256;
    const intentId = randomUUID();
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"), 14,
      (source, target, options) => verifiedMove(source, target, {
        ...options,
        beforeRename: async () => { await fsp.writeFile(file, "BBBB"); },
      }));
    await expect(bin.recycleFile(RECYCLE_CAP, file, "reviewed", {
      intentId, expectedSource, sha256,
    })).rejects.toThrow("source changed at rename");
    const intent = await dbCtx.handle.db.selectFrom("recycle_intents").selectAll()
      .where("id", "=", intentId).executeTakeFirstOrThrow();
    expect(intent.state).toBe("needs_review");
    expect(await fsp.readFile(intent.recycle_path, "utf8")).toBe("BBBB");
    expect(await bin.recoverIntent(intentId)).toBeNull();
    expect(await dbCtx.handle.db.selectFrom("recycle_items").select("id")
      .where("id", "=", intentId).executeTakeFirst()).toBeUndefined();
  });

  it("refuses a reviewed A-to-B source replacement at the final recycle boundary", async () => {
    const file = await makeSource("reviewed-swap.mkv", "AAAA");
    const expectedSource = await lstatSourceIdentity(file);
    const sha256 = (await sourceContentSnapshot(file, expectedSource)).sha256;
    const parked = path.join(tmp, "parked-A.mkv");
    await fsp.rename(file, parked);
    await fsp.writeFile(file, "BBBB");
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"));
    await expect(bin.recycleFile(RECYCLE_CAP, file, "reviewed", { intentId: randomUUID(), expectedSource, sha256 })).rejects.toThrow();
    expect(await fsp.readFile(file, "utf8")).toBe("BBBB");
    expect(await fsp.readFile(parked, "utf8")).toBe("AAAA");
  });

  it("recovers a moved reviewed file after the receipt insert fails", async () => {
    const file = await makeSource("receipt-failure.mkv", "reviewed bytes");
    const expectedSource = await lstatSourceIdentity(file);
    const expectedMtime = (await statIdentity(file)).mtime;
    const sha256 = (await sourceContentSnapshot(file, expectedSource)).sha256;
    const intentId = randomUUID();
    const recycleDir = path.join(tmp, "recycle");
    const bin = new RecycleBin(dbCtx.handle.db, recycleDir);
    await sql`create trigger fail_recycle_receipt before insert on recycle_items begin select raise(abort, 'simulated receipt failure'); end`.execute(dbCtx.handle.db);
    await expect(bin.recycleFile(RECYCLE_CAP, file, "reviewed", { intentId, expectedSource, expectedMtime, sha256 })).rejects.toThrow();
    await sql`drop trigger fail_recycle_receipt`.execute(dbCtx.handle.db);
    const freshBin = new RecycleBin(dbCtx.handle.db, recycleDir);
    const recovered = await freshBin.recoverIntent(intentId);
    expect(recovered?.id).toBe(intentId);
    expect(await fsp.readFile(recovered!.recycle_path, "utf8")).toBe("reviewed bytes");
    await expect(fsp.stat(file)).rejects.toThrow();
  });
  it("refuses recovery when the reviewed timestamp changed after an interrupted move", async () => {
    const file = await makeSource("recovery-timestamp.mkv", "reviewed bytes");
    const expectedSource = await lstatSourceIdentity(file);
    const expectedMtime = (await statIdentity(file)).mtime;
    const sha256 = (await sourceContentSnapshot(file, expectedSource)).sha256;
    const intentId = randomUUID();
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"));
    await sql`create trigger fail_recycle_receipt before insert on recycle_items begin select raise(abort, 'simulated receipt failure'); end`.execute(dbCtx.handle.db);
    await expect(bin.recycleFile(RECYCLE_CAP, file, "reviewed", {
      intentId, expectedSource, expectedMtime, sha256,
    })).rejects.toThrow();
    await sql`drop trigger fail_recycle_receipt`.execute(dbCtx.handle.db);
    const intent = await dbCtx.handle.db.selectFrom("recycle_intents").selectAll()
      .where("id", "=", intentId).executeTakeFirstOrThrow();
    const changedTime = new Date(Date.parse(expectedMtime) + 60_000);
    await fsp.utimes(intent.recycle_path, changedTime, changedTime);
    expect(await bin.recoverIntent(intentId)).toBeNull();
    expect((await dbCtx.handle.db.selectFrom("recycle_intents").select("state")
      .where("id", "=", intentId).executeTakeFirstOrThrow()).state).toBe("needs_review");
    expect(await dbCtx.handle.db.selectFrom("recycle_items").select("id")
      .where("id", "=", intentId).executeTakeFirst()).toBeUndefined();
    expect(await fsp.readFile(intent.recycle_path, "utf8")).toBe("reviewed bytes");
  });

  it("recovers A's receipt while preserving a new B at its former path", async () => {
    const file = await makeSource("reoccupied.mkv", "AAAA");
    const expectedSource = await lstatSourceIdentity(file);
    const sha256 = (await sourceContentSnapshot(file, expectedSource)).sha256;
    const intentId = randomUUID();
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"));
    await sql`create trigger fail_recycle_receipt before insert on recycle_items begin select raise(abort, 'simulated receipt failure'); end`.execute(dbCtx.handle.db);
    await expect(bin.recycleFile(RECYCLE_CAP, file, "reviewed", { intentId, expectedSource, sha256 })).rejects.toThrow();
    await fsp.writeFile(file, "BBBB");
    await sql`drop trigger fail_recycle_receipt`.execute(dbCtx.handle.db);
    const receipt = await bin.recoverIntent(intentId);
    expect(receipt?.id).toBe(intentId);
    expect(await fsp.readFile(receipt!.recycle_path, "utf8")).toBe("AAAA");
    expect(await fsp.readFile(file, "utf8")).toBe("BBBB");
  });
  it("V3-C1: recycleFile fails closed without a guard-issued capability (a forged one is rejected)", async () => {
    const file = await makeSource("nocap.mkv");
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"));
    // no capability at all
    // @ts-expect-error — deliberately omitting the capability to prove the low-level fence
    await expect(bin.recycleFile(file, "x")).rejects.toMatchObject({ code: "EFFECT_CAPABILITY_REQUIRED" });
    // a hand-forged look-alike capability is rejected (not minted by the broker)
    const forged = { effectClass: "FILESYSTEM_DESTRUCTIVE", op: "recycle", mode: "normal", issuedAt: Date.now() } as unknown as typeof RECYCLE_CAP;
    await expect(bin.recycleFile(forged, file, "x")).rejects.toMatchObject({ code: "EFFECT_CAPABILITY_REQUIRED" });
    // the file is untouched — the destructive op never ran
    await expect(fsp.stat(file)).resolves.toBeTruthy();
  });

  it("recycles, restores, and purges after retention", async () => {
    const file = await makeSource("deleteme.mkv");
    const content = await fsp.readFile(file, "utf8");
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"), 14);

    const item = await bin.recycleFile(RECYCLE_CAP, file, "upgrade replaced this file");
    await expect(fsp.stat(file)).rejects.toThrow();
    expect(await fsp.readFile(item.recycle_path, "utf8")).toBe(content);

    await bin.restore(item.id);
    expect(await fsp.readFile(file, "utf8")).toBe(content);

    const again = await bin.recycleFile(RECYCLE_CAP, file, "removed again");
    await dbCtx.handle.db
      .updateTable("recycle_items")
      .set({ retention_until: "2000-01-01T00:00:00.000Z" })
      .where("id", "=", again.id)
      .execute();
    expect(await bin.purgeExpired(RECYCLE_CAP)).toMatchObject({ purged: 1, needsReview: 0, failed: 0 });
    await expect(fsp.stat(again.recycle_path)).rejects.toThrow();
  });

  it("refuses restore onto an occupied path", async () => {
    const file = await makeSource("occupied.mkv");
    const bin = new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle"));
    const item = await bin.recycleFile(RECYCLE_CAP, file, "test");
    await fsp.writeFile(file, "new occupant");
    await expect(bin.restore(item.id)).rejects.toThrow(/occupied/);
  });
});

describe("archive extraction guards", () => {
  it("refuses a symlink leaf without changing the outside file", async ({ skip }) => {
    const outside = path.join(tmp, "original.txt");
    const dest = path.join(tmp, "extracted");
    await fsp.mkdir(dest);
    await fsp.writeFile(outside, "original");
    const target = path.join(dest, "victim.txt");
    try { await fsp.symlink(outside, target, "file"); }
    catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        skip("Windows requires file-symlink privilege; Linux CI exercises this fixture");
        return;
      }
      throw error;
    }
    const zip = new AdmZip();
    zip.addFile("victim.txt", Buffer.from("replacement"));
    const archive = path.join(tmp, "symlink-leaf.zip");
    zip.writeZip(archive);
    await expect(extractZip(archive, dest)).rejects.toThrow(ArchiveSafetyError);
    expect(await fsp.readFile(outside, "utf8")).toBe("original");
    expect((await fsp.lstat(target)).isSymbolicLink()).toBe(true);
  });

  it("refuses a linked destination parent without changing the outside file", async () => {
    const outside = path.join(tmp, "outside");
    const dest = path.join(tmp, "extracted");
    await fsp.mkdir(outside);
    await fsp.mkdir(dest);
    await fsp.writeFile(path.join(outside, "victim.txt"), "original");
    await fsp.symlink(outside, path.join(dest, "linked"), process.platform === "win32" ? "junction" : "dir");
    const zip = new AdmZip();
    zip.addFile("linked/victim.txt", Buffer.from("replacement"));
    const archive = path.join(tmp, "linked.zip");
    zip.writeZip(archive);
    await expect(extractZip(archive, dest)).rejects.toThrow(ArchiveSafetyError);
    expect(await fsp.readFile(path.join(outside, "victim.txt"), "utf8")).toBe("original");
  });

  it.each(["hardlink", "regular"])("refuses an occupied %s leaf without overwriting it", async (kind) => {
    const outside = path.join(tmp, "original.txt");
    const dest = path.join(tmp, "extracted");
    await fsp.mkdir(dest);
    await fsp.writeFile(outside, "original");
    const target = path.join(dest, "victim.txt");
    if (kind === "hardlink") await fsp.link(outside, target);
    else await fsp.writeFile(target, "original");
    const zip = new AdmZip();
    zip.addFile("victim.txt", Buffer.from("replacement"));
    const archive = path.join(tmp, "occupied.zip");
    zip.writeZip(archive);
    await expect(extractZip(archive, dest)).rejects.toThrow(ArchiveSafetyError);
    expect(await fsp.readFile(outside, "utf8")).toBe("original");
    expect(await fsp.readFile(target, "utf8")).toBe("original");
  });

  it("extracts a normal archive and skips traversal entries", async () => {
    // adm-zip sanitizes traversal names on ADD, so craft the hostile archive with raw zip
    // structures (Python's zipfile writes entry names verbatim).
    const archive = path.join(tmp, "release.zip");
    const { execFileSync } = await import("node:child_process");
    const script = [
      "import zipfile, sys",
      `z = zipfile.ZipFile(r'${archive.replace(/\\/g, "\\\\")}', 'w')`,
      "z.writestr('season/episode1.mkv', 'ep1')",
      "z.writestr('../../evil.sh', 'pwned')",
      "z.close()",
    ].join("\n");
    try {
      execFileSync("python", ["-c", script]);
    } catch {
      execFileSync("python3", ["-c", script]);
    }

    const dest = path.join(tmp, "extracted");
    await fsp.mkdir(dest, { recursive: true });
    const result = await extractZip(archive, dest);
    expect(result.extractedFiles).toHaveLength(1);
    expect(result.skipped[0]!.reason).toContain("traversal");
    await expect(fsp.stat(path.join(tmp, "evil.sh"))).rejects.toThrow();
    expect(await fsp.readFile(path.join(dest, "season", "episode1.mkv"), "utf8")).toBe("ep1");
  });

  it("rejects archives exceeding the entry budget", async () => {
    const zip = new AdmZip();
    for (let i = 0; i < 20; i++) zip.addFile(`f${i}.txt`, Buffer.from("x"));
    const archive = path.join(tmp, "many.zip");
    zip.writeZip(archive);
    await expect(
      extractZip(archive, path.join(tmp, "out"), { maxEntries: 10 })
    ).rejects.toThrow(ArchiveSafetyError);
  });
});

// Real cross-filesystem coverage: MEDIARR_TEST_ALT_VOLUME points at a directory on a DIFFERENT
// device (CI/container mounts a tmpfs). Skipped when unset — the Linux container lane runs it.
const ALT_VOLUME = process.env["MEDIARR_TEST_ALT_VOLUME"];

describe.skipIf(!ALT_VOLUME)("cross-device operations (real EXDEV boundary)", () => {
  async function altSource(name: string): Promise<string> {
    const dir = path.join(ALT_VOLUME!, `dl-${randomUUID().slice(0, 8)}`);
    await fsp.mkdir(dir, { recursive: true });
    const p = path.join(dir, name);
    await fsp.writeFile(p, `alt-payload-${name}-${"z".repeat(9000)}`);
    return p;
  }

  it("plans copy (never hardlink) across devices and warns about storage doubling", async () => {
    const source = await altSource("Seeding.Movie.mkv");
    const target = path.join(tmp, "library", "Seeding Movie", "Seeding Movie.mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: POLICY,
      preserveSource: true, // torrent still seeding
    });
    expect(plan.files[0]!.crossDevice).toBe(true);
    expect(plan.files[0]!.strategy).toBe("copy");
    expect(plan.warnings.some((w) => w.includes("doubling storage"))).toBe(true);

    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    await expect(fsp.stat(source)).resolves.toBeTruthy(); // seeding source untouched
    expect(await quickHash(target)).toBe(await quickHash(source));
  });

  it("cross-device move runs copy→verify→place→verify→unlink for real", async () => {
    const source = await altSource("finished.nzb.mkv");
    const hash = await quickHash(source);
    const target = path.join(tmp, "library", "finished.mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    expect(plan.files[0]!.crossDevice).toBe(true);
    expect(plan.files[0]!.strategy).toBe("move");

    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const kinds = await dbCtx.handle.db
      .selectFrom("file_operations")
      .select(["kind"])
      .where("plan_id", "=", plan.id)
      .orderBy("step_index")
      .execute();
    expect(kinds.map((k) => k.kind)).toEqual(["mkdir", "copy", "verify", "place", "verify", "unlink"]);

    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(await quickHash(target)).toBe(hash);
    await expect(fsp.stat(source)).rejects.toThrow(); // unlinked only after verified place
  });

  it("diagnosePair explains the split-mount problem in plain language", async () => {
    const { diagnosePair } = await import("./topology.js");
    const sourceDir = path.join(ALT_VOLUME!, "probe");
    await fsp.mkdir(sourceDir, { recursive: true });
    const diagnosis = await diagnosePair(sourceDir, tmp, { preferHardlink: true, allowReflink: false });
    expect(diagnosis.sameDevice).toBe(false);
    expect(diagnosis.hardlinkPossible).toBe(false);
    expect(diagnosis.recommendedStrategy).toBe("copy");
    expect(diagnosis.warnings.some((w) => w.includes("different filesystems"))).toBe(true);
  });
});

describe("topology doctor", () => {
  it("probes capabilities empirically and reports free space", async () => {
    const probe = await probeDirectory(tmp, { symlink: true });
    expect(probe.exists).toBe(true);
    expect(probe.writable).toBe(true);
    expect(probe.supportsAtomicRename).toBe(true);
    expect(probe.deviceId).toBeTruthy();
    expect(typeof probe.supportsHardlink).toBe("boolean");
    expect(typeof probe.supportsSymlink).toBe("boolean");
    expect((await probeDirectory(tmp)).supportsSymlink).toBeNull();
    // the probe leaves no throwaway files behind, including its symlink
    expect(readdirSync(tmp).some((name) => name.startsWith(".mediarr-probe-"))).toBe(false);
    if (process.platform !== "win32") expect(probe.supportsSymlink).toBe(true);
    expect(probe.caseSensitive).not.toBeNull();
    if (probe.freeBytes !== null) expect(probe.freeBytes).toBeGreaterThan(0);
  });

  it("explains a missing directory in plain language", async () => {
    const probe = await probeDirectory(path.join(tmp, "does-not-exist"));
    expect(probe.exists).toBe(false);
    expect(probe.warnings[0]).toContain("path mapping");
  });
});
