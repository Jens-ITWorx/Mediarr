import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  LinkedMoveIncompleteError,
  LinkedSourceReplacedError,
  NoReplaceRenameUnsupportedError,
  PlacementTargetOccupiedError,
  linkFallbackFailure,
  MoveSourceChangedAtRenameError,
  observeIdentityFence,
  renameNoReplaceKnownUnsupported,
  setNoReplaceMoveTestHooks,
  sourceContentSnapshot,
  verifiedMove,
  type LinkedMoveIntent,
} from "./fsops.js";
import { clearTopologyCache } from "./topology.js";
import { ImportExecutor, SimulatedCrashError } from "./executor.js";
import { planImport } from "./plan.js";
import { testWriteAuthorizer } from "./testing.js";

/**
 * S7 — Unraid shfs (probed 2026-10-29, kernel 6.12.54-Unraid) answers renameat2(RENAME_NOREPLACE)
 * with EINVAL while link(2) works, refuses an occupied target with EEXIST and keeps (dev, ino).
 * The native helper is replaced by a hook that injects exactly that EINVAL; link/unlink are real.
 */
let tmp: string;
let nativeCalls: ("rename" | "verify-only")[];

function injectEinval(): void {
  setNoReplaceMoveTestHooks({
    nativeRename: async (_source, _target, mode) => {
      nativeCalls.push(mode);
      if (mode === "rename") throw new NoReplaceRenameUnsupportedError("EINVAL");
    },
  });
}

const einval = async (): Promise<void> => {
  throw new NoReplaceRenameUnsupportedError("EINVAL");
};
/** A caller that journals the linked-move intent (the fallback refuses callers without one). */
const journaled = { onLinkedMoveIntent: async () => undefined };

const ino = (p: string) => String(statSync(p, { bigint: true }).ino);
const dev = (p: string) => String(statSync(p, { bigint: true }).dev);

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-s7-"));
  mkdirSync(path.join(tmp, "src"));
  mkdirSync(path.join(tmp, "lib"));
  nativeCalls = [];
  clearTopologyCache();
  injectEinval();
});
afterEach(() => {
  setNoReplaceMoveTestHooks(undefined);
  clearTopologyCache();
  rmSync(tmp, { recursive: true, force: true });
});

describe("S7 link+unlink fallback when renameat2(RENAME_NOREPLACE) returns EINVAL", () => {
  it("moves the same object via link+unlink and journals the intent before the link", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const identity = { dev: dev(source), ino: ino(source) };
    const intents: { intent: LinkedMoveIntent; targetExisted: boolean }[] = [];
    await verifiedMove(source, target, {
      onLinkedMoveIntent: async (intent) => {
        intents.push({ intent, targetExisted: existsSync(target) });
      },
    });
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("reviewed-bytes");
    expect({ dev: dev(target), ino: ino(target) }).toEqual(identity);
    expect(statSync(target).nlink).toBe(1);
    expect(intents).toEqual([
      {
        intent: {
          sourcePath: source,
          targetPath: target,
          deviceId: identity.dev,
          inode: identity.ino,
          linkCount: 1,
        },
        targetExisted: false,
      },
    ]);
    expect(nativeCalls).toEqual(["rename"]);
    expect(renameNoReplaceKnownUnsupported(identity.dev)).toBe(true);
  });

  it("caches the unsupported device so later moves skip the failing syscall", async () => {
    for (const name of ["a", "b", "c"]) writeFileSync(path.join(tmp, "src", name), name);
    await verifiedMove(path.join(tmp, "src", "a"), path.join(tmp, "lib", "a"), journaled);
    await verifiedMove(path.join(tmp, "src", "b"), path.join(tmp, "lib", "b"), journaled);
    expect(nativeCalls).toEqual(["rename"]);
    clearTopologyCache();
    await verifiedMove(path.join(tmp, "src", "c"), path.join(tmp, "lib", "c"), journaled);
    expect(nativeCalls).toEqual(["rename", "rename"]);
    for (const name of ["a", "b", "c"])
      expect(readFileSync(path.join(tmp, "lib", name), "utf8")).toBe(name);
  });

  it("anchored moves keep the native source verification (verify-only) once the device is cached", async () => {
    for (const name of ["a", "b"]) writeFileSync(path.join(tmp, "src", name), name);
    await verifiedMove(path.join(tmp, "src", "a"), path.join(tmp, "lib", "a"), {
      ...journaled,
      anchorParents: true,
    });
    await verifiedMove(path.join(tmp, "src", "b"), path.join(tmp, "lib", "b"), {
      ...journaled,
      anchorParents: true,
    });
    expect(nativeCalls).toEqual(["rename", "verify-only"]);
    expect(readFileSync(path.join(tmp, "lib", "b"), "utf8")).toBe("b");
    expect(existsSync(path.join(tmp, "src", "b"))).toBe(false);
  });

  it("P3-1: refuses the fallback for a caller without a journal (recycle, quarantine)", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    await expect(verifiedMove(source, target)).rejects.toThrow(/LINK_FALLBACK_UNJOURNALED/);
    expect(readFileSync(source, "utf8")).toBe("reviewed-bytes");
    expect(existsSync(target)).toBe(false);
  });

  it("refuses an occupied target exactly like a NOREPLACE collision (EEXIST) and touches nothing", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    await expect(
      verifiedMove(source, target, {
        ...journaled,
        // the occupant appears after the occupancy pre-check, right before placement
        beforeRename: async () => writeFileSync(target, "occupant"),
      })
    ).rejects.toBeInstanceOf(PlacementTargetOccupiedError);
    expect(readFileSync(target, "utf8")).toBe("occupant");
    expect(readFileSync(source, "utf8")).toBe("reviewed-bytes");
  });

  it("P3-4: a source swapped right before the link is SOURCE_REPLACED, nothing is placed", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    setNoReplaceMoveTestHooks({
      nativeRename: einval,
      beforeLink: async () => {
        renameSync(source, `${source}.original`);
        writeFileSync(source, "reviewed-bytes");
      },
    });
    const error = await verifiedMove(source, target, journaled).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedSourceReplacedError);
    expect(error).toBeInstanceOf(MoveSourceChangedAtRenameError);
    expect((error as Error).message).toMatch(/^SOURCE_REPLACED/);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("reviewed-bytes");
    expect(readFileSync(`${source}.original`, "utf8")).toBe("reviewed-bytes");
  });

  it("P3-2: a source that gained a name before the link is refused and the new link removed", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    setNoReplaceMoveTestHooks({
      nativeRename: einval,
      beforeLink: async () => linkSync(source, path.join(tmp, "src", "other-name.mkv")),
    });
    await expect(verifiedMove(source, target, journaled)).rejects.toThrow(/hardlink ownership/);
    expect(existsSync(target)).toBe(false);
    expect(statSync(source).nlink).toBe(2);
  });

  it("P2-1: a source name swapped between link and unlink is put back, never deleted", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const reviewedIno = ino(source);
    setNoReplaceMoveTestHooks({
      nativeRename: einval,
      afterLink: async () => {
        rmSync(source); // the reviewed object survives under the target name
        writeFileSync(source, "FOREIGN-FILE");
      },
    });
    const error = await verifiedMove(source, target, journaled).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedMoveIncompleteError);
    expect((error as Error).message).toMatch(/SOURCE_REPLACED/);
    expect(readFileSync(source, "utf8")).toBe("FOREIGN-FILE");
    expect(ino(target)).toBe(reviewedIno);
    expect(readdirSync(path.join(tmp, "src")).filter((n) => n.includes("mediarr-retire"))).toEqual(
      []
    );
  });

  it("P3-2: the source name is kept when the object has more names than source + target", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    setNoReplaceMoveTestHooks({
      nativeRename: einval,
      afterLink: async () => linkSync(source, path.join(tmp, "src", "third-name.mkv")),
    });
    await expect(verifiedMove(source, target, journaled)).rejects.toThrow(/LINK_COUNT_CHANGED/);
    expect(statSync(source).nlink).toBe(3);
    expect(ino(source)).toBe(ino(target));
  });

  it("P3-3: EXDEV from the link fallback carries its own reason code", () => {
    expect(linkFallbackFailure("EXDEV")).toMatch(/^LINK_FALLBACK_EXDEV/);
    expect(linkFallbackFailure("EPERM")).toMatch(/^LINK_FALLBACK_UNSUPPORTED.*EPERM/);
  });

  it("a crash between link and unlink leaves both names on the one reviewed object", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    setNoReplaceMoveTestHooks({
      nativeRename: einval,
      afterLink: async () => {
        throw new Error("simulated crash");
      },
    });
    await expect(verifiedMove(source, target, journaled)).rejects.toThrow("simulated crash");
    expect(ino(source)).toBe(ino(target));
    expect(statSync(source).nlink).toBe(2);
  });
});

describe("S7 executor journal: rename-source move on a filesystem without RENAME_NOREPLACE", () => {
  let dbCtx: TestDbContext;
  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await dbCtx.cleanup();
  });

  async function movePlan(name = "Movie.mkv") {
    const source = path.join(tmp, "src", name);
    const target = path.join(tmp, "lib", "Movie", name);
    writeFileSync(source, "MOVIE-BYTES-0123456789");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    return { plan, source, target, executor };
  }
  const steps = (planId: string) =>
    dbCtx.handle.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", planId)
      .orderBy("step_index")
      .execute();

  it("completes through the fallback and leaves no runtime intent in the completed journal", async () => {
    const { plan, source, target, executor } = await movePlan();
    const sourceIno = ino(source);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("completed");
    expect(existsSync(source)).toBe(false);
    expect(ino(target)).toBe(sourceIno);
    for (const step of await steps(plan.id)) {
      expect(step.state).toBe("done");
      expect(JSON.parse(step.expected)).not.toHaveProperty("linkMoveIntent");
    }
  });

  it("a crash after link journals the intent; a fresh executor finishes by unlinking the source name", async () => {
    const { plan, source, target, executor } = await movePlan();
    const sourceIno = ino(source);
    setNoReplaceMoveTestHooks({
      nativeRename: async () => {
        throw new NoReplaceRenameUnsupportedError("EINVAL");
      },
      afterLink: async () => {
        throw new SimulatedCrashError(1);
      },
    });
    await expect(executor.execute(plan.id)).rejects.toBeInstanceOf(SimulatedCrashError);
    expect(ino(source)).toBe(sourceIno);
    expect(ino(target)).toBe(sourceIno);
    const place = (await steps(plan.id)).find((step) => step.kind === "place")!;
    expect(place.state).toBe("in_progress");
    expect(JSON.parse(place.expected).linkMoveIntent).toEqual({
      sourcePath: source,
      targetPath: target,
      deviceId: dev(source),
      inode: sourceIno,
      linkCount: 1,
    });

    injectEinval();
    const resumed = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    const report = await resumed.execute(plan.id);
    expect(report.status).toBe("completed");
    expect(existsSync(source)).toBe(false);
    expect(ino(target)).toBe(sourceIno);
    expect(statSync(target).nlink).toBe(1);
    const done = (await steps(plan.id)).find((step) => step.kind === "place")!;
    expect(JSON.parse(done.expected)).not.toHaveProperty("linkMoveIntent");
  });

  it("resume never deletes a different object that now holds the source path", async () => {
    const { plan, source, target, executor } = await movePlan();
    setNoReplaceMoveTestHooks({
      nativeRename: async () => {
        throw new NoReplaceRenameUnsupportedError("EINVAL");
      },
      afterLink: async () => {
        throw new SimulatedCrashError(1);
      },
    });
    await expect(executor.execute(plan.id)).rejects.toBeInstanceOf(SimulatedCrashError);
    // someone replaces the source NAME with a new file before the restart
    rmSync(source);
    writeFileSync(source, "SOMEONE-ELSES-FILE");

    injectEinval();
    const resumed = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    const report = await resumed.execute(plan.id);
    expect(report.status).toBe("completed");
    expect(readFileSync(source, "utf8")).toBe("SOMEONE-ELSES-FILE");
    expect(readFileSync(target, "utf8")).toBe("MOVIE-BYTES-0123456789");
  });

  it("P3-4: a source swapped at the link is reviewed as SOURCE_REPLACED, not an occupied target", async () => {
    const { plan, source, target, executor } = await movePlan();
    setNoReplaceMoveTestHooks({
      nativeRename: einval,
      beforeLink: async () => {
        renameSync(source, `${source}.original`);
        writeFileSync(source, "MOVIE-BYTES-0123456789");
      },
    });
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(report.sourceChanged).toBe(true);
    const place = (await steps(plan.id)).find((step) => step.kind === "place")!;
    expect(place.error).toMatch(/^SOURCE_REPLACED/);
    expect(place.error).not.toMatch(/occupied/);
    expect(existsSync(target)).toBe(false);
  });
});

describe("S8 identity drift: (dev, ino) changed while path, size, mtime and hash still match", () => {
  /** Mover-style rewrite: same bytes and mtime on a NEW inode at the same path. */
  const STAMP = 1_700_000_000; // whole seconds: exactly representable on every filesystem
  let rewrites = 0;
  function moverRewrite(p: string, bytes?: string): void {
    // keep every earlier inode allocated (unique names): Linux reuses freed inode numbers at once
    const kept = `${p}.cache-copy-${++rewrites}`;
    renameSync(p, kept);
    writeFileSync(`${p}.array`, bytes ?? readFileSync(kept));
    utimesSync(`${p}.array`, STAMP, STAMP); // the mover preserves timestamps
    renameSync(`${p}.array`, p);
  }

  async function recorded(p: string) {
    utimesSync(p, STAMP, STAMP);
    const snapshot = await sourceContentSnapshot(p);
    return { ...snapshot.identity, mtimeNs: snapshot.mtimeNs, sha256: snapshot.sha256 };
  }

  it("observeIdentityFence: same / reverified / unproven / replaced", async () => {
    const file = path.join(tmp, "src", "a.mkv");
    writeFileSync(file, "MOVIE-BYTES");
    const evidence = await recorded(file);
    expect((await observeIdentityFence(file, evidence)).status).toBe("same");

    moverRewrite(file);
    const drift = await observeIdentityFence(file, evidence);
    expect(drift.status).toBe("drift-reverified");
    if (drift.status === "drift-reverified") {
      expect(drift.current.inode).toBe(ino(file));
      expect(drift.sha256).toBe(evidence.sha256);
    }
    const { sha256: _sha, ...withoutHash } = evidence;
    void _sha;
    expect((await observeIdentityFence(file, withoutHash)).status).toBe("drift-unproven");

    // same size, different bytes → an ordinary replacement
    moverRewrite(file, "MOVIE-BYTEZ");
    expect((await observeIdentityFence(file, evidence)).status).toBe("replaced");
  });

  it("observeIdentityFence: a changed mtime or size is a replacement, never drift", async () => {
    const file = path.join(tmp, "src", "a.mkv");
    writeFileSync(file, "MOVIE-BYTES");
    const evidence = await recorded(file);
    renameSync(file, `${file}.old`);
    writeFileSync(file, "MOVIE-BYTES");
    utimesSync(file, new Date(0), new Date(1_000_000));
    expect((await observeIdentityFence(file, evidence)).status).toBe("replaced");
    rmSync(file);
    writeFileSync(file, "MOVIE-BYTES-LONGER");
    expect((await observeIdentityFence(file, evidence)).status).toBe("replaced");
    rmSync(file);
    expect((await observeIdentityFence(file, evidence)).status).toBe("missing");
  });

  describe("executor fence", () => {
    let dbCtx: TestDbContext;
    beforeEach(async () => {
      dbCtx = await createSqliteTestDb();
      setNoReplaceMoveTestHooks(undefined);
    });
    afterEach(async () => {
      await dbCtx.cleanup();
    });

    async function reviewedMove(withHash: boolean) {
      const source = path.join(tmp, "src", "Movie.mkv");
      const target = path.join(tmp, "lib", "Movie", "Movie.mkv");
      writeFileSync(source, "MOVIE-BYTES-0123456789");
      const sha = (await sourceContentSnapshot(source)).sha256;
      const plan = await planImport({
        files: [
          {
            sourcePath: source,
            targetPath: target,
            role: "media",
            ...(withHash ? { sourceContentSha256: sha } : {}),
          },
        ],
        policy: { preferHardlink: false, allowReflink: false, allowMove: true },
        preserveSource: false,
      });
      const executor = new ImportExecutor(dbCtx.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
      });
      await executor.createPlan(plan);
      return { plan, source, target, executor };
    }

    it("re-proves the hash, takes no destructive step and asks for an identity refresh", async () => {
      const { plan, source, target, executor } = await reviewedMove(true);
      moverRewrite(source);
      const report = await executor.execute(plan.id);
      expect(report.status).toBe("needs_review");
      expect(report.sourceChanged).toBe(true);
      expect(report.reason).toMatch(/IDENTITY_DRIFT_REVERIFIED/);
      expect(readFileSync(source, "utf8")).toBe("MOVIE-BYTES-0123456789");
      expect(existsSync(target)).toBe(false);
    });

    it("without a stored hash the drift becomes review work (unproven), never a move", async () => {
      const { plan, source, target, executor } = await reviewedMove(false);
      moverRewrite(source);
      const report = await executor.execute(plan.id);
      expect(report.status).toBe("needs_review");
      const ops = await dbCtx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", plan.id)
        .execute();
      expect(ops.some((op) => (op.error ?? "").includes("IDENTITY_DRIFT_UNPROVEN"))).toBe(true);
      expect(readFileSync(source, "utf8")).toBe("MOVIE-BYTES-0123456789");
      expect(existsSync(target)).toBe(false);
    });
  });
});
