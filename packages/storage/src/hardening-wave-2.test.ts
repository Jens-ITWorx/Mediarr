import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor, SimulatedCrashError } from "./executor.js";
import {
  caseFoldSibling,
  copyToPartial,
  fsyncDirectory,
  lstatFence,
  observeFullContentReads,
  partialPathFor,
  sourceContentSnapshot,
  statIdentity,
} from "./fsops.js";
import { sweepInterruptedImports } from "./interrupted-imports.js";
import { OwnershipGraph } from "./ownership.js";
import { planImport } from "./plan.js";
import { continuesStem, sidecarOwner } from "./sidecars.js";
import {
  captureTargetContainment,
  isWithin,
  realPathAllowingMissing,
  targetContainmentVerifier,
  WorkbenchPathError,
} from "./target-containment.js";
import { testWriteAuthorizer } from "./testing.js";
import { cachedDeviceProbe, clearTopologyCache } from "./topology.js";

let dbCtx: TestDbContext;
let tmp: string;

beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-hw2-"));
  mkdirSync(path.join(tmp, "src"), { recursive: true });
  mkdirSync(path.join(tmp, "lib"), { recursive: true });
  clearTopologyCache();
});
afterEach(async () => {
  observeFullContentReads(undefined);
  await dbCtx.cleanup();
  if (!isWithin(tmpdir(), tmp) || !path.basename(tmp).startsWith("mediarr-hw2-"))
    throw new Error("Unsafe fixture cleanup");
  rmSync(tmp, { recursive: true, force: true });
});

/** Pseudo-random bytes so head/tail samples never describe the middle of the file. */
function payload(size: number, seed = 7): Buffer {
  const out = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("S3 — a reviewed same-device rename reads the file a bounded number of times", () => {
  for (const anchored of [false, true]) {
    it(`${anchored ? "anchored native" : "plain"} rename: at most 2 complete-content reads`, async () => {
      const bytes = payload(256 * 1024);
      const source = path.join(tmp, "src", "Reviewed.mkv");
      const target = path.join(tmp, "lib", "Movie (2020)", "Movie (2020).mkv");
      writeFileSync(source, bytes);
      const plan = await planImport({
        files: [{ sourcePath: source, targetPath: target, role: "media", sourceContentSha256: sha(bytes) }],
        policy: { preferHardlink: false, allowReflink: false, allowMove: true },
        preserveSource: false,
        probeCapabilities: false,
      });
      plan.captureTargetIdentity = true;
      expect(plan.files[0]!.strategy).toBe("move");
      const executor = new ImportExecutor(dbCtx.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
        ...(anchored ? { anchorMoveParents: true } : {}),
      });
      await executor.createPlan(plan);
      const reads: string[] = [];
      observeFullContentReads((filePath, kind) => reads.push(`${kind}:${path.basename(filePath)}`));
      const report = await executor.execute(plan.id);
      observeFullContentReads(undefined);
      expect(report.status).toBe("completed");
      expect(readFileSync(target).equals(bytes)).toBe(true);
      expect(existsSync(source)).toBe(false);
      expect(reads.length).toBeLessThanOrEqual(2);
      // the placement receipt is still journaled from the bound proof
      const place = await dbCtx.handle.db
        .selectFrom("file_operations")
        .select("expected")
        .where("plan_id", "=", plan.id)
        .where("kind", "=", "place")
        .executeTakeFirstOrThrow();
      expect(JSON.parse(place.expected).targetReceipt.sha256).toBe(sha(bytes));
    });
  }

  it("still refuses a same-size in-place rewrite made at the rename boundary", async () => {
    const bytes = payload(64 * 1024);
    const source = path.join(tmp, "src", "Swap.mkv");
    const target = path.join(tmp, "lib", "Swap.mkv");
    writeFileSync(source, bytes);
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media", sourceContentSha256: sha(bytes) }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      probeCapabilities: false,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      beforeMoveRename: async (from) => {
        writeFileSync(from, payload(64 * 1024, 99)); // same size, same inode, different bytes
      },
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(["failed", "needs_review"]).toContain(report.status);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(source)).toBe(true);
  });
});

describe("S4 — partials and reservations never leak", () => {
  it("copyToPartial removes the partial it created when the copy is aborted", async () => {
    const source = path.join(tmp, "src", "Abort.mkv");
    const target = path.join(tmp, "lib", "Abort.mkv");
    writeFileSync(source, payload(3 * 1024 * 1024));
    const controller = new AbortController();
    await expect(
      copyToPartial(source, target, {
        signal: controller.signal,
        onCreated: () => controller.abort(),
      })
    ).rejects.toThrow();
    expect(existsSync(partialPathFor(target))).toBe(false);
    expect(readdirSync(path.join(tmp, "lib"))).toEqual([]);
  });

  it("never removes an unknown object that replaced the partial name", async () => {
    const source = path.join(tmp, "src", "Swap.mkv");
    const target = path.join(tmp, "lib", "Swap.mkv");
    writeFileSync(source, payload(1024));
    const partial = partialPathFor(target);
    await expect(
      copyToPartial(source, target, {
        onCreated: async () => {
          await fsp.rename(partial, path.join(tmp, "lib", "moved-away"));
          writeFileSync(partial, "someone else's object");
        },
      })
    ).rejects.toThrow();
    expect(readFileSync(partial, "utf8")).toBe("someone else's object");
  });

  async function interruptedCopyPlan() {
    const source = path.join(tmp, "src", "Crash.mkv");
    const target = path.join(tmp, "lib", "Crash.mkv");
    writeFileSync(source, payload(200 * 1024));
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
      probeCapabilities: false,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      // mkdir=0, copy=1: crash right after the copy is journaled done (partial on disk)
      failpoint: { stepIndex: 1, when: "after-mark" },
    });
    await executor.createPlan(plan);
    await expect(executor.execute(plan.id)).rejects.toBeInstanceOf(SimulatedCrashError);
    // A real crash never reaches `finally`: restore what a killed process leaves behind.
    const db = dbCtx.handle.db;
    await db
      .updateTable("import_plans")
      .set({ status: "executing" })
      .where("id", "=", plan.id)
      .execute();
    await db
      .insertInto("space_reservations")
      .values({
        id: randomUUID(),
        plan_id: plan.id,
        device_id: plan.files[0]!.targetDevice,
        volume_root: tmp,
        bytes: 200 * 1024,
        created_at: new Date().toISOString(),
        released_at: null,
      })
      .execute();
    // the dead owner's lease row stays behind, expired
    await db
      .insertInto("import_plan_executions")
      .values({
        plan_id: plan.id,
        owner: "dead-process",
        started_at: new Date(Date.now() - 600_000).toISOString(),
        lease_expires_at: new Date(Date.now() - 300_000).toISOString(),
      })
      .execute();
    return { plan, source, target, partial: partialPathFor(target) };
  }

  it("the sweep releases reservations, retires the plan and removes the recorded partial", async () => {
    const { plan, partial } = await interruptedCopyPlan();
    expect(existsSync(partial)).toBe(true);
    const report = await sweepInterruptedImports(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    });
    expect(report).toMatchObject({ plansRetired: 1, reservationsReleased: 1, partialsRemoved: 1 });
    expect(existsSync(partial)).toBe(false);
    const row = await dbCtx.handle.db
      .selectFrom("import_plans")
      .select(["status", "error"])
      .where("id", "=", plan.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("needs_review");
    expect(row.error).toMatch(/INTERRUPTED_EXECUTION/);
    const live = await dbCtx.handle.db
      .selectFrom("space_reservations")
      .select("id")
      .where("plan_id", "=", plan.id)
      .where("released_at", "is", null)
      .execute();
    expect(live).toEqual([]);
    // the plan stays resumable: a new execution completes it
    const resumed = await new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    }).execute(plan.id);
    expect(resumed.status).toBe("completed");
  });

  it("the sweep leaves a plan alone while its execution lease is live", async () => {
    const { plan, partial } = await interruptedCopyPlan();
    await dbCtx.handle.db
      .updateTable("import_plan_executions")
      .set({ owner: "live-owner", lease_expires_at: new Date(Date.now() + 60_000).toISOString() })
      .where("plan_id", "=", plan.id)
      .execute();
    const report = await sweepInterruptedImports(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    });
    expect(report).toMatchObject({ plansRetired: 0, reservationsReleased: 0, partialsRemoved: 0 });
    expect(existsSync(partial)).toBe(true);
  });

  it("the sweep never removes a partial whose identity differs from the journal record", async () => {
    const { partial } = await interruptedCopyPlan();
    // keep the recorded object allocated so its inode number cannot be reused
    await fsp.rename(partial, path.join(tmp, "lib", "kept-original"));
    writeFileSync(partial, "a different object at the partial name");
    const report = await sweepInterruptedImports(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    });
    expect(report.partialsRemoved).toBe(0);
    expect(report.partialsLeft).toBe(1);
    expect(readFileSync(partial, "utf8")).toBe("a different object at the partial name");
  });

  it("without filesystem authority the sweep frees bookkeeping but touches no file", async () => {
    const { partial } = await interruptedCopyPlan();
    const report = await sweepInterruptedImports(dbCtx.handle.db, {
      authorizeWrite: async () => null,
    });
    expect(report).toMatchObject({ plansRetired: 1, reservationsReleased: 1, partialsRemoved: 0 });
    expect(existsSync(partial)).toBe(true);
  });

  it("P1-1: never sweeps a lease-less executing plan (other writers, or a plan between executions)", async () => {
    const { plan, partial } = await interruptedCopyPlan();
    await dbCtx.handle.db.deleteFrom("import_plan_executions").execute();
    // a deletion / music-dedup style row: `executing` without any import lease
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("import_plans")
      .values({
        id: "deletion-plan",
        status: "executing",
        plan: JSON.stringify({ kind: "deletion", items: [] }),
        correlation_id: "c",
        created_at: now,
        updated_at: new Date(Date.now() - 365 * 86_400_000).toISOString(),
        completed_at: null,
        error: null,
        op_count: 0,
      })
      .execute();
    const report = await sweepInterruptedImports(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    });
    expect(report).toMatchObject({ plansRetired: 0, reservationsReleased: 0, partialsRemoved: 0 });
    expect(existsSync(partial)).toBe(true);
    for (const id of [plan.id, "deletion-plan"])
      expect(
        (
          await dbCtx.handle.db
            .selectFrom("import_plans")
            .select("status")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("executing");
  });

  it("P1-1: sweeps a lease-less import plan only when it predates the lease migration", async () => {
    const { plan } = await interruptedCopyPlan();
    const db = dbCtx.handle.db;
    await db.deleteFrom("import_plan_executions").execute();
    const ancient = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await db
      .updateTable("space_reservations")
      .set({ created_at: ancient })
      .where("plan_id", "=", plan.id)
      .execute();
    await db.updateTable("import_plans").set({ updated_at: ancient }).where("id", "=", plan.id).execute();
    // an old non-import row stays untouched even though it is just as old
    await db
      .insertInto("import_plans")
      .values({
        id: "dedup-plan",
        status: "executing",
        plan: JSON.stringify({ version: 2, canonical: {}, duplicate: {} }),
        correlation_id: "c",
        created_at: ancient,
        updated_at: ancient,
        completed_at: null,
        error: null,
        op_count: 0,
      })
      .execute();
    const report = await sweepInterruptedImports(db, { authorizeWrite: testWriteAuthorizer() });
    expect(report).toMatchObject({ plansRetired: 1, reservationsReleased: 1, partialsRemoved: 1 });
    expect(
      (await db.selectFrom("import_plans").select("status").where("id", "=", "dedup-plan").executeTakeFirstOrThrow())
        .status
    ).toBe("executing");
  });

  it("P2-2: an execution that lost its lease stops before the placing rename", async () => {
    const bytes = payload(32 * 1024);
    const source = path.join(tmp, "src", "Lost.mkv");
    const target = path.join(tmp, "lib", "Lost.mkv");
    writeFileSync(source, bytes);
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media", sourceContentSha256: sha(bytes) }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      probeCapabilities: false,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      beforeMoveRename: async () => {
        // the sweep (or another executor) takes the plan over while this one is still running
        await dbCtx.handle.db
          .updateTable("import_plan_executions")
          .set({ owner: "sweep:other" })
          .where("plan_id", "=", plan.id)
          .execute();
      },
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("failed");
    expect(report.reason).toMatch(/LEASE_LOST/);
    expect(readFileSync(source).equals(bytes)).toBe(true);
    expect(existsSync(target)).toBe(false);
    // the superseded execution records nothing over the new owner's decision
    expect(
      (await dbCtx.handle.db.selectFrom("import_plans").select("status").where("id", "=", plan.id).executeTakeFirstOrThrow())
        .status
    ).toBe("executing");
    // and does not delete the new owner's lease
    expect(
      (await dbCtx.handle.db.selectFrom("import_plan_executions").select("owner").where("plan_id", "=", plan.id).executeTakeFirst())
        ?.owner
    ).toBe("sweep:other");
  });

  it("a finished execution leaves no execution lease behind", async () => {
    const source = path.join(tmp, "src", "Done.mkv");
    writeFileSync(source, payload(1024));
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: path.join(tmp, "lib", "Done.mkv"), role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
      probeCapabilities: false,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(
      await dbCtx.handle.db.selectFrom("import_plan_executions").selectAll().execute()
    ).toEqual([]);
  });
});

describe("S5 — directory fsync", () => {
  it("is best-effort and succeeds on a real directory", async () => {
    await expect(fsyncDirectory(tmp)).resolves.toBeUndefined();
  });
  it.skipIf(process.platform === "win32")("surfaces a missing directory", async () => {
    await expect(fsyncDirectory(path.join(tmp, "missing"))).rejects.toThrow();
  });
});

describe("S6 — a cross-device journal move reads the placed copy back completely", () => {
  async function crossDevicePlan(size = 512 * 1024) {
    const bytes = payload(size);
    const source = path.join(tmp, "src", "Cross.mkv");
    const target = path.join(tmp, "lib", "Cross.mkv");
    writeFileSync(source, bytes);
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      probeCapabilities: false,
    });
    // Simulate a second filesystem: the journal takes the copy → verify → place → verify → unlink path.
    plan.files[0]!.crossDevice = true;
    return { bytes, source, target, plan };
  }

  it("moves with one source read plus one read-back", async () => {
    const { bytes, source, target, plan } = await crossDevicePlan();
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const reads: string[] = [];
    observeFullContentReads((_, kind) => reads.push(kind));
    expect((await executor.execute(plan.id)).status).toBe("completed");
    observeFullContentReads(undefined);
    expect(readFileSync(target).equals(bytes)).toBe(true);
    expect(existsSync(source)).toBe(false);
    // copy, partial read-back, and one source re-read before the unlink (P2-1)
    expect(reads).toEqual(["copy", "snapshot", "snapshot"]);
  });

  it("detects corrupted middle bytes of the partial (head/tail intact) and copies again", async () => {
    const { bytes, source, target, plan } = await crossDevicePlan();
    // copy = step 1; crash right after it so the partial can be corrupted before verification
    const crashing = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      failpoint: { stepIndex: 1, when: "after-mark" },
    });
    await crashing.createPlan(plan);
    await expect(crashing.execute(plan.id)).rejects.toBeInstanceOf(SimulatedCrashError);
    const partial = partialPathFor(target);
    const handle = await fsp.open(partial, "r+");
    await handle.write(Buffer.from("CORRUPTED-MIDDLE"), 0, 16, 256 * 1024);
    await handle.close();
    const resumed = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    const report = await resumed.execute(plan.id);
    // a head/tail sample would have placed the corrupted partial and unlinked the source
    expect(report.status).toBe("completed");
    expect(readFileSync(target).equals(bytes)).toBe(true);
    expect(existsSync(source)).toBe(false);
  });

  it("P2-1: re-reads the source before unlinking even when every identity fence still matches", async () => {
    const { source, plan } = await crossDevicePlan(64 * 1024);
    const crashing = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      failpoint: { stepIndex: 4, when: "after-mark" },
    });
    await crashing.createPlan(plan);
    await expect(crashing.execute(plan.id)).rejects.toBeInstanceOf(SimulatedCrashError);
    // a timestamp-preserving tagger: same inode, same size, mtime restored. Make the recorded
    // fence describe the rewritten file so ONLY the content re-read can tell them apart.
    const edited = payload(64 * 1024, 11);
    writeFileSync(source, edited);
    await dbCtx.handle.db
      .updateTable("import_partial_artifacts")
      .set({ source_fence: JSON.stringify(await lstatFence(source)) })
      .where("plan_id", "=", plan.id)
      .execute();
    const report = await new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    }).execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(readFileSync(source).equals(edited)).toBe(true);
  });

  it("refuses to unlink a source rewritten after it was copied", async () => {
    const { source, plan } = await crossDevicePlan(64 * 1024);
    // place = step 3; crash after the placement, then rewrite the source with new bytes
    const crashing = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      failpoint: { stepIndex: 4, when: "after-mark" },
    });
    await crashing.createPlan(plan);
    await expect(crashing.execute(plan.id)).rejects.toBeInstanceOf(SimulatedCrashError);
    const replacement = payload(64 * 1024, 3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(source, replacement);
    const report = await new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    }).execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(readFileSync(source).equals(replacement)).toBe(true);
  });
});

describe("S14 — planning never writes topology probes without write authority", () => {
  const policy = { preferHardlink: true, allowReflink: false, allowMove: false };
  it("skips probes (and hardlink) when the authority is denied", async () => {
    const source = path.join(tmp, "src", "Probe.mkv");
    writeFileSync(source, "bytes");
    const before = readdirSync(path.join(tmp, "lib"));
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: path.join(tmp, "lib", "Probe.mkv"), role: "media" }],
      policy,
      preserveSource: true,
      authorizeProbe: async () => null,
    });
    expect(readdirSync(path.join(tmp, "lib"))).toEqual(before);
    expect(plan.files[0]!.strategy).toBe("copy");
    expect(plan.warnings.some((w) => w.includes("not authorized"))).toBe(true);
  });

  it("probes once under authority and reuses the device cache without it", async () => {
    const source = path.join(tmp, "src", "Probe.mkv");
    writeFileSync(source, "bytes");
    const files = [{ sourcePath: source, targetPath: path.join(tmp, "lib", "Probe.mkv"), role: "media" as const }];
    let authorized = 0;
    const first = await planImport({
      files,
      policy,
      preserveSource: true,
      authorizeProbe: async () => {
        authorized++;
        return testWriteAuthorizer()();
      },
    });
    expect(authorized).toBe(1);
    const device = String(statSync(path.join(tmp, "lib")).dev);
    const cached = cachedDeviceProbe(device, path.join(tmp, "lib"));
    expect(cachedDeviceProbe(device, path.join(tmp, "src"))).toBeNull(); // another share of the same device
    expect(cached).not.toBeNull();
    const second = await planImport({
      files,
      policy,
      preserveSource: true,
      authorizeProbe: async () => {
        authorized++;
        return null;
      },
    });
    expect(authorized).toBe(1); // the cached device probe answered
    expect(second.files[0]!.strategy).toBe(first.files[0]!.strategy);
  });
});

describe("S15 — only a missing component counts as missing", () => {
  it("resolves a not-yet-existing target below an existing directory", async () => {
    const resolved = await realPathAllowingMissing(path.join(tmp, "lib", "new", "file.mkv"));
    expect(resolved.endsWith(path.join("new", "file.mkv"))).toBe(true);
  });
  it("refuses a dangling link instead of treating it as missing", async () => {
    const link = path.join(tmp, "lib", "dangling");
    try {
      symlinkSync(path.join(tmp, "nowhere"), link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return; // the platform refuses link creation for this user; nothing to prove
    }
    await expect(realPathAllowingMissing(path.join(link, "file.mkv"))).rejects.toBeInstanceOf(
      WorkbenchPathError
    );
  });
});

describe("S16 — per-step target containment verifier", () => {
  it("re-proves the final, partial and directory targets and fails closed elsewhere", async () => {
    const target = path.join(tmp, "lib", "Show", "Show - S01E01.mkv");
    mkdirSync(path.dirname(target), { recursive: true });
    const verify = targetContainmentVerifier([await captureTargetContainment(path.join(tmp, "lib"), target)]);
    expect(await verify(target)).toBe(true);
    expect(await verify(partialPathFor(target))).toBe(true);
    expect(await verify(path.dirname(target))).toBe(true);
    expect(await verify(path.join(tmp, "lib", "Other.mkv"))).toBe(false);
    expect(await verify("")).toBe(false);
  });
  it("refuses a target redirected outside its root by a link", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-hw2-outside-"));
    try {
      const link = path.join(tmp, "lib", "Linked");
      try {
        symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      } catch {
        return;
      }
      await expect(
        captureTargetContainment(path.join(tmp, "lib"), path.join(link, "Movie.mkv"))
      ).rejects.toBeInstanceOf(WorkbenchPathError);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("S18 — case-fold collisions compare NFC names", () => {
  it("finds a decomposed sibling of a precomposed target", async () => {
    writeFileSync(path.join(tmp, "lib", "Amélie.mkv"), "x");
    const hit = await caseFoldSibling(path.join(tmp, "lib", "AMÉLIE.mkv"));
    expect(hit && path.basename(hit)).toBe("Amélie.mkv");
  });
  it("plans an in-plan NFC case-fold collision", async () => {
    const a = path.join(tmp, "src", "a.mkv");
    const b = path.join(tmp, "src", "b.mkv");
    writeFileSync(a, "a");
    writeFileSync(b, "b");
    const plan = await planImport({
      files: [
        { sourcePath: a, targetPath: path.join(tmp, "lib", "Amélie.mkv"), role: "media" },
        { sourcePath: b, targetPath: path.join(tmp, "lib", "AMÉLIE.mkv"), role: "media" },
      ],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
      probeCapabilities: false,
    });
    expect(plan.collisions.some((c) => c.kind === "in-plan-casefold")).toBe(true);
  });
});

describe("S21 — sidecar ownership", () => {
  const media = [
    { sourcePath: "/dl/Show.S01E0.mkv" },
    { sourcePath: "/dl/Show.S01E01.mkv" },
    { sourcePath: "/dl/Show.S01E01-extended.mkv" },
  ];
  it("picks the longest stem at a boundary", () => {
    expect(sidecarOwner("Show.S01E01.en.srt", media)?.sourcePath).toBe("/dl/Show.S01E01.mkv");
    expect(sidecarOwner("Show.S01E01-extended.en.srt", media)?.sourcePath).toBe(
      "/dl/Show.S01E01-extended.mkv"
    );
    expect(sidecarOwner("Show.S01E0.nfo", media)?.sourcePath).toBe("/dl/Show.S01E0.mkv");
    expect(sidecarOwner("Show.S01E012.srt", media)).toBeUndefined();
  });
  it("requires a ./-/space boundary", () => {
    expect(continuesStem("Movie 2020.en.srt", "Movie 2020")).toBe(true);
    expect(continuesStem("Movie 2020 forced.srt", "Movie 2020")).toBe(true);
    expect(continuesStem("Movie 20201.srt", "Movie 2020")).toBe(false);
  });
});

describe("S13 — bounded orphan scan with a resumable cursor", () => {
  it("reports a directory permission refusal as incomplete without hiding other roots", async () => {
    const root = path.join(tmp, "lib");
    const denied = path.join(tmp, "denied");
    const readable = path.join(root, "orphan.mkv");
    writeFileSync(readable, "readable");
    const read = vi.spyOn(fsp, "readdir").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      const result = await new OwnershipGraph(dbCtx.handle.db).scanOrphans([denied, root]);
      expect(result).toMatchObject({
        orphans: [{ path: readable }], examined: 1, complete: false, nextCursor: null,
        unavailableCount: 1,
        unavailablePaths: [{ path: denied, operation: "list-directory", reason: "permission-denied" }],
      });
    } finally {
      read.mockRestore();
    }
  });

  it("keeps missing and inaccessible files distinct when a scan must continue", async () => {
    const root = path.join(tmp, "lib");
    const [gone, denied, readable] = ["a.mkv", "b.mkv", "c.mkv"].map((name) => path.join(root, name)) as [string, string, string];
    for (const file of [gone, denied, readable]) writeFileSync(file, "file");
    const graph = new OwnershipGraph(dbCtx.handle.db, async (file) => {
      if (file === gone) throw Object.assign(new Error("removed"), { code: "ENOENT" });
      if (file === denied) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return statIdentity(file);
    });
    const page = await graph.scanOrphans([root], { maxFiles: 2 });
    expect(page).toMatchObject({
      orphans: [], examined: 2, complete: false, nextCursor: { rootIndex: 0, after: ["c.mkv"] },
      unavailableCount: 2, unavailablePaths: [
        { path: gone, operation: "stat-file", reason: "missing" },
        { path: denied, operation: "stat-file", reason: "permission-denied" },
      ],
    });
    expect(await graph.scanOrphans([root], { maxFiles: 2, cursor: page.nextCursor })).toMatchObject({
      orphans: [{ path: readable }], examined: 1, complete: true, nextCursor: null, unavailableCount: 0,
    });
  });

  it("visits every file exactly once across capped runs", async () => {
    const root = path.join(tmp, "lib");
    for (const dir of ["a", "b", "c"]) {
      mkdirSync(path.join(root, dir), { recursive: true });
      for (let i = 0; i < 4; i++) writeFileSync(path.join(root, dir, `f${i}.mkv`), dir + i);
    }
    const graph = new OwnershipGraph(dbCtx.handle.db);
    const seen: string[] = [];
    let cursor = null;
    for (let run = 0; run < 10; run++) {
      const result = await graph.scanOrphans([root], { maxFiles: 5, cursor });
      seen.push(...result.orphans.map((o) => path.relative(root, o.path)));
      if (result.complete) break;
      expect(result.examined).toBe(5);
      cursor = result.nextCursor;
    }
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
  });
  it("keeps a vanished continuation path visible as incomplete evidence", async () => {
    const root = path.join(tmp, "lib");
    const [first, removed, last] = ["a.mkv", "b.mkv", "c.mkv"].map((name) => path.join(root, name)) as [string, string, string];
    for (const file of [first, removed, last]) writeFileSync(file, "file");
    const graph = new OwnershipGraph(dbCtx.handle.db);
    const firstPage = await graph.scanOrphans([root], { maxFiles: 1 });
    rmSync(removed);
    const secondPage = await graph.scanOrphans([root], { maxFiles: 1, cursor: firstPage.nextCursor });
    expect(secondPage).toMatchObject({
      orphans: [{ path: last }], complete: false, nextCursor: null, unavailableCount: 1,
      unavailablePaths: [{ path: removed, operation: "stat-file", reason: "missing" }],
    });
  });
  it("caps reported orphans", async () => {
    const root = path.join(tmp, "lib");
    for (let i = 0; i < 6; i++) writeFileSync(path.join(root, `o${i}.mkv`), String(i));
    const result = await new OwnershipGraph(dbCtx.handle.db).scanOrphans([root], { maxOrphans: 2 });
    expect(result.orphans).toHaveLength(2);
    expect(result.truncatedOrphans).toBe(true);
    expect(result.complete).toBe(true);
  });
});

describe("fence helpers", () => {
  it("lstatFence follows content writes", async () => {
    const file = path.join(tmp, "src", "fence.bin");
    writeFileSync(file, "one");
    const before = await lstatFence(file);
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(file, "two");
    const after = await lstatFence(file);
    expect(after.inode).toBe(before.inode);
    expect(after.mtimeNs).not.toBe(before.mtimeNs);
    expect((await sourceContentSnapshot(file)).sha256).toBe(sha(Buffer.from("two")));
  });
});
