import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  LinkedMoveIncompleteError,
  NoReplaceRenameUnsupportedError,
  linkedMoveParkedPath,
  partialPathFor,
  retireLinkedSource,
  setNoReplaceMoveTestHooks,
  verifiedCrossDeviceMove,
  verifiedMove,
  type LinkedMoveIntent,
  type NoReplaceMoveTestHooks,
} from "./fsops.js";
import { clearTopologyCache } from "./topology.js";
import { ImportExecutor, SimulatedCrashError } from "./executor.js";
import { planImport } from "./plan.js";
import { RecycleBin } from "./recycle.js";
import { Quarantine } from "./quarantine.js";
import { scanPayload } from "./payload-guard.js";
import { testDestructiveAuthorizer, testWriteAuthorizer } from "./testing.js";

/** Safety re-review of the S7 fallback: post-commit rollback, retire atomicity, churn, EXDEV. */
let tmp: string;
let ctx: TestDbContext;

const einval = async (_s: string, _t: string, mode: "rename" | "verify-only") => {
  if (mode === "rename") throw new NoReplaceRenameUnsupportedError("EINVAL");
};
const shfs = (extra: NoReplaceMoveTestHooks = {}) =>
  setNoReplaceMoveTestHooks({ nativeRename: einval, ...extra });
const journaled = { onLinkedMoveIntent: async () => undefined };
const ino = (p: string) => String(statSync(p, { bigint: true }).ino);
const dev = (p: string) => String(statSync(p, { bigint: true }).dev);
const parkedNames = (dir: string) => readdirSync(dir).filter((n) => n.includes("mediarr-retire"));
const intentOf = (source: string, target: string): LinkedMoveIntent => ({
  sourcePath: source,
  targetPath: target,
  deviceId: dev(source),
  inode: ino(source),
});
const cap = async () => (await testDestructiveAuthorizer()())!;
const exdev = async () => ({ status: "LINK_FAILED", errno: "EXDEV" });

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-s7-safety-"));
  for (const dir of ["src", "lib", "quarantine", "downloads"]) mkdirSync(path.join(tmp, dir));
  clearTopologyCache();
  shfs();
});
afterEach(async () => {
  setNoReplaceMoveTestHooks(undefined);
  clearTopologyCache();
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("P1 a committed cross-device move is never rolled back", () => {
  it("a failing directory fsync after the source unlink keeps the only copy", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "only-copy-bytes");
    shfs({
      afterSourceUnlink: async () => {
        throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      },
    });
    const unconfirmed: unknown[] = [];
    await verifiedCrossDeviceMove(source, target, {
      onDurabilityUnconfirmed: (error) => unconfirmed.push(error),
    });
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("only-copy-bytes");
    expect(unconfirmed).toHaveLength(1);
  });
});

describe("P2 retire: uninterruptible, journaled private name, identity-gated", () => {
  it("an abort during retire never leaves a parked name", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const abort = new AbortController();
    shfs({ afterLink: async () => abort.abort() });
    await verifiedMove(source, target, { ...journaled, signal: abort.signal }).catch(() => null);
    expect(existsSync(source)).toBe(false);
    expect(statSync(target).nlink).toBe(1);
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
  });

  it("a directory at the source name is never parked or touched", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    shfs({
      afterLink: async () => {
        rmSync(source);
        mkdirSync(source);
        writeFileSync(path.join(source, "inside.txt"), "user data");
      },
    });
    const error = await verifiedMove(source, target, journaled).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedMoveIncompleteError);
    expect((error as Error).message).toMatch(/SOURCE_REPLACED/);
    expect(readFileSync(path.join(source, "inside.txt"), "utf8")).toBe("user data");
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
  });

  it("hardlink churn after the link is review work and nothing is parked", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    shfs({ afterLink: async () => linkSync(source, path.join(tmp, "src", "seeding-copy.mkv")) });
    const error = await verifiedMove(source, target, journaled).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/LINK_COUNT_CHANGED.*another hardlink/);
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
    expect(statSync(source).nlink).toBe(3);
  });

  it("a retire interrupted after parking is settled from the intent-derived private name", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const intent = intentOf(source, target);
    linkSync(source, target);
    renameSync(source, linkedMoveParkedPath(intent)); // the crash point inside retire
    expect(await retireLinkedSource(intent, 1)).toBe("ok");
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
    expect(statSync(target).nlink).toBe(1);
    expect(await retireLinkedSource(intent, 1)).toBe("source-gone"); // idempotent
  });

  it("a parked name whose source path was re-created stays for review, nothing deleted", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const intent = intentOf(source, target);
    linkSync(source, target);
    renameSync(source, linkedMoveParkedPath(intent));
    writeFileSync(source, "re-created by the client");
    const result = await retireLinkedSource(intent, 1);
    expect(typeof result === "object" && result.review).toMatch(/PARKED_REVIEW/);
    expect(readFileSync(source, "utf8")).toBe("re-created by the client");
    expect(readFileSync(linkedMoveParkedPath(intent), "utf8")).toBe("reviewed-bytes");
  });
});

describe("P3 EXDEV between shares (one shfs device, no links)", () => {
  it("a move that allows copying continues with the verified cross-device copy", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    shfs({ linkPhase: exdev });
    await verifiedMove(source, target, journaled);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("reviewed-bytes");
  });

  it("the executor refuses with LINK_FALLBACK_EXDEV and drops its write-ahead intent", async () => {
    const source = path.join(tmp, "src", "Movie.mkv");
    const target = path.join(tmp, "lib", "Movie", "Movie.mkv");
    writeFileSync(source, "MOVIE-BYTES-0123456789");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    const executor = new ImportExecutor(ctx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    shfs({ linkPhase: exdev });
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    const place = (
      await ctx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", plan.id)
        .execute()
    ).find((step) => step.kind === "place")!;
    expect(place.error).toMatch(/LINK_FALLBACK_EXDEV/);
    expect(JSON.parse(place.expected)).not.toHaveProperty("linkMoveIntent");
    expect(readFileSync(source, "utf8")).toBe("MOVIE-BYTES-0123456789");
  });

  it("an executor crash inside retire (name parked) is settled on resume", async () => {
    const source = path.join(tmp, "src", "Movie.mkv");
    const target = path.join(tmp, "lib", "Movie", "Movie.mkv");
    writeFileSync(source, "MOVIE-BYTES-0123456789");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    const executor = new ImportExecutor(ctx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const intent = intentOf(source, target);
    shfs({
      afterLink: async () => {
        renameSync(source, linkedMoveParkedPath(intent));
        throw new SimulatedCrashError(1);
      },
    });
    await expect(executor.execute(plan.id)).rejects.toBeInstanceOf(SimulatedCrashError);
    shfs();
    const resumed = new ImportExecutor(ctx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    expect((await resumed.execute(plan.id)).status).toBe("completed");
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
    expect(statSync(target).nlink).toBe(1);
  });
});

describe("P3 recycle restore and quarantine bookkeeping", () => {
  const bin = () => new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"));

  it("an interrupted restore with extra hardlinks becomes review, never silently reset", async () => {
    const file = path.join(tmp, "src", "Film.mkv");
    writeFileSync(file, "film-bytes");
    const item = await bin().recycleFile(await cap(), file, "test");
    shfs({
      afterLink: async () => {
        throw new SimulatedCrashError(0);
      },
    });
    await expect(bin().restore(item.id, await cap())).rejects.toBeInstanceOf(SimulatedCrashError);
    shfs();
    linkSync(file, path.join(tmp, "src", "another-name.mkv"));
    await expect(bin().restore(item.id, await cap())).rejects.toThrow(/needs review/);
    const intent = await ctx.handle.db
      .selectFrom("recycle_intents")
      .select("state")
      .executeTakeFirstOrThrow();
    expect(intent.state).toBe("needs_review");
    expect(readFileSync(item.recycle_path, "utf8")).toBe("film-bytes");
    expect(readFileSync(file, "utf8")).toBe("film-bytes");
  });

  const PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const quarantine = () => new Quarantine(ctx.handle.db, path.join(tmp, "quarantine"));
  const rows = () => ctx.handle.db.selectFrom("quarantine_items").selectAll().execute();

  it("an EXDEV quarantine continues with the copy and keeps its (confirmed) record", async () => {
    const bad = path.join(tmp, "downloads", "bonus.exe");
    writeFileSync(bad, PE);
    shfs({ linkPhase: exdev });
    const scan = await scanPayload([bad]);
    const [record] = await quarantine().quarantine(await cap(), scan.denied, {
      reason: "denied-payload",
    });
    expect(existsSync(bad)).toBe(false);
    expect(existsSync(record!.quarantinePath)).toBe(true);
    const [row] = await rows();
    expect(row!.evidence).not.toContain("mediarrPendingMove");
  });

  async function pendingRecord(placed: "nothing" | "partial" | "copy", originalKept = true) {
    const bad = path.join(tmp, "downloads", "bonus.exe");
    writeFileSync(bad, PE);
    const quarantinePath = path.join(tmp, "quarantine", "batch", "bonus.exe");
    mkdirSync(path.dirname(quarantinePath), { recursive: true });
    if (placed === "partial") writeFileSync(partialPathFor(quarantinePath), PE.subarray(0, 4));
    if (placed === "copy") writeFileSync(quarantinePath, PE);
    await ctx.handle.db
      .insertInto("quarantine_items")
      .values({
        id: "q1",
        grab_id: null,
        original_path: bad,
        quarantine_path: quarantinePath,
        size_bytes: PE.length,
        device_id: dev(bad),
        inode: ino(bad),
        reason: "denied-payload",
        classification: "denied",
        evidence: JSON.stringify({
          reason: "x",
          evidence: [],
          mediarrPendingMove: { linkCount: 1 },
        }),
        quarantined_at: new Date().toISOString(),
        released_at: null,
        released_reason: null,
      })
      .execute();
    if (!originalKept) rmSync(bad);
    return { bad, quarantinePath };
  }

  it("a copy interrupted mid-way: the partial is removed and the record dropped", async () => {
    const { bad, quarantinePath } = await pendingRecord("partial");
    expect(await quarantine().recoverInterrupted()).toBe(0); // no authority: nothing changes
    expect(existsSync(partialPathFor(quarantinePath))).toBe(true);
    expect(await quarantine().recoverInterrupted(await cap())).toBe(1);
    expect(existsSync(partialPathFor(quarantinePath))).toBe(false);
    expect(await rows()).toEqual([]);
    expect(existsSync(bad)).toBe(true);
  });

  it("a placed copy whose original was never unlinked keeps both and becomes review", async () => {
    const { bad, quarantinePath } = await pendingRecord("copy");
    expect(await quarantine().recoverInterrupted(await cap())).toBe(1);
    expect(existsSync(quarantinePath)).toBe(true);
    expect(existsSync(bad)).toBe(true);
    const [row] = await rows();
    expect(row!.evidence).toMatch(/both are kept/);
    // review-marked rows are not reprocessed and the operator may resolve them
    expect(await quarantine().recoverInterrupted(await cap())).toBe(0);
    await quarantine().resolve("q1", "released", "operator checked");
  });

  it("a finished copy (original gone) is confirmed", async () => {
    const { quarantinePath } = await pendingRecord("copy", false);
    expect(await quarantine().recoverInterrupted()).toBe(1);
    expect(existsSync(quarantinePath)).toBe(true);
    const [row] = await rows();
    expect(row!.evidence).not.toContain("mediarrPendingMove");
  });

  it("resolve refuses a record whose move is still settling", async () => {
    await pendingRecord("partial");
    await expect(quarantine().resolve("q1", "released", "operator")).rejects.toThrow(/settled/);
    const [row] = await rows();
    expect(row!.released_at).toBeNull();
  });
});
