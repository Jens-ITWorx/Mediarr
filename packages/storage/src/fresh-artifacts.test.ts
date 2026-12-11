import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { ImportExecutor, type ExecutorOptions, type FreshArtifactCreation } from "./executor.js";
import { planImport, type ImportStrategy } from "./plan.js";
import { copyToPartial, partialPathFor, reflink, sourceContentSnapshot } from "./fsops.js";
import * as fsops from "./fsops.js";
import { testWriteAuthorizer } from "./testing.js";
import { captureTargetContainment } from "./target-containment.js";

describe.each(await testDialects())("execution-owned fresh artifacts [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let root: string;
  let source: string;
  let target: string;
  beforeEach(async () => {
    fsops.setNoReplaceMoveTestHooks();
    fsops.forgetRenameNoReplaceSupport();
    ctx = await create();
    root = await mkdtemp(path.join(tmpdir(), "mediarr-fresh-artifacts-"));
    source = path.join(root, "source.flac");
    target = path.join(root, "library", "target.flac");
    await mkdir(path.dirname(target));
    await writeFile(source, "original synthetic bytes");
  });
  afterEach(async () => {
    fsops.setNoReplaceMoveTestHooks();
    fsops.forgetRenameNoReplaceSupport();
    vi.restoreAllMocks();
    await ctx.cleanup();
    if (
      !path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep) ||
      !path.basename(root).startsWith("mediarr-fresh-artifacts-")
    )
      throw new Error("Unsafe fixture cleanup");
    await rm(root, { recursive: true, force: true });
  });
  async function prepared(
    strategy: ImportStrategy = "copy",
    options: Partial<ExecutorOptions> = {}
  ) {
    const plan = await planImport({
      files: [
        {
          sourcePath: source,
          targetPath: target,
          role: "media",
          sourceContentSha256: (await sourceContentSnapshot(source)).sha256,
        },
      ],
      policy: { preferHardlink: false, allowReflink: false, allowMove: strategy === "move" },
      preserveSource: strategy !== "move",
      probeCapabilities: false,
    });
    plan.captureTargetIdentity = true;
    plan.files[0]!.strategy = strategy;
    if (strategy !== "copy") {
      plan.requiredBytes = 0;
      plan.volumeReservations = [];
    }
    const executor = new ImportExecutor(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      requireFreshArtifacts: true,
      ...(options.onFreshArtifactCreated
        ? { freshCopyContainment: await captureTargetContainment(root, target) }
        : {}),
      ...options,
    });
    await executor.createPlan(plan);
    return { plan, executor };
  }

  it("refuses a fresh journal whose copy target differs from the frozen plan", async () => {
    const foreign = path.join(root, "foreign.flac");
    const { plan, executor } = await prepared();
    await ctx.handle.db
      .updateTable("file_operations")
      .set({ target_path: foreign })
      .where("plan_id", "=", plan.id)
      .where("kind", "=", "copy")
      .execute();
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    await expect(readFile(partialPathFor(foreign))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
  });

  it("retains an unknown partial injected after authorization", async () => {
    const { plan, executor } = await prepared("copy", {
      authorizeWrite: async () => {
        await writeFile(partialPathFor(target), "unrelated sentinel");
        return testWriteAuthorizer()();
      },
    });
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(await readFile(partialPathFor(target), "utf8")).toBe("unrelated sentinel");
    expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses an unrelated same-byte final instead of adopting it", async () => {
    const { plan, executor } = await prepared("copy", {
      authorizeWrite: async () => {
        await writeFile(target, "original synthetic bytes");
        return testWriteAuthorizer()();
      },
    });
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
    const steps = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
    expect(steps.some((step) => step.expected.includes("targetReceipt"))).toBe(false);
  });

  it.each(["copy", "hardlink", "move"] as const)(
    "accepts only its own %s output",
    async (strategy) => {
      const { plan, executor } = await prepared(strategy);
      expect((await executor.execute(plan.id)).status).toBe("completed");
      expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
      if (strategy === "move")
        await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
    }
  );

  it.runIf(process.platform === "linux")(
    "places its reviewed exclusive move through the link fallback",
    async () => {
      fsops.setNoReplaceMoveTestHooks({
        nativeRename: async (_source, _target, mode) => {
          if (mode === "rename") throw new fsops.NoReplaceRenameUnsupportedError("EOPNOTSUPP");
        },
      });
      const { plan, executor } = await prepared("move");
      expect(await executor.execute(plan.id)).toMatchObject({ status: "completed" });
      expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
      await expect(fsp.lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await fsp.lstat(target)).nlink).toBe(1);
    }
  );

  it.runIf(process.platform === "linux")(
    "places its descriptor-owned copy through the real no-replace link fallback",
    async () => {
      fsops.setNoReplaceMoveTestHooks({
        nativeRename: async (_source, _target, mode) => {
          if (mode === "rename") throw new fsops.NoReplaceRenameUnsupportedError("EOPNOTSUPP");
        },
      });
      let retained: FileHandle | undefined;
      try {
        const { plan, executor } = await prepared("copy", {
          onFreshArtifactCreated: async (artifact) => {
            retained = artifact.handle;
          },
          afterFreshSourceRetired: async (from, to, expected) => {
            expect(from).toBe(partialPathFor(target));
            expect(to).toBe(target);
            retained = await fsops.handoffOwnedFileHandle(retained!, to, expected);
          },
        });
        expect(await executor.execute(plan.id)).toMatchObject({ status: "completed" });
        expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
        expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
        await expect(readFile(partialPathFor(target))).rejects.toMatchObject({ code: "ENOENT" });
        const placed = await fsp.lstat(target, { bigint: true });
        expect(placed.ino).toBe((await retained!.stat({ bigint: true })).ino);
        expect(placed.nlink).toBe(1n);
      } finally {
        await retained?.close();
      }
    }
  );

  it
    .runIf(process.platform === "linux")
    .each(["extra alias", "foreign target", "revoked authority"])(
    "retains a fresh linked move on %s",
    async (change) => {
      let allowed = true;
      fsops.setNoReplaceMoveTestHooks({
        nativeRename: async (_source, _target, mode) => {
          if (mode === "rename") throw new fsops.NoReplaceRenameUnsupportedError("EOPNOTSUPP");
        },
        afterLink: async (_source, placed) => {
          if (change === "extra alias") await fsp.link(placed, path.join(root, "extra.bin"));
          else if (change === "foreign target") {
            await rename(placed, path.join(root, "held.bin"));
            await writeFile(placed, "original synthetic bytes");
          } else allowed = false;
        },
      });
      const { plan, executor } = await prepared("move", { verifyTarget: async () => allowed });
      expect((await executor.execute(plan.id)).status).not.toBe("completed");
      expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
      expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
    }
  );

  it
    .runIf(process.platform === "linux")
    .each([
      "extra link",
      "same-byte target replacement",
      "same-byte partial replacement",
      "changed bytes",
      "revoked target authority",
    ] as const)("retains both names when linked-copy retirement sees %s", async (change) => {
    let allowed = true;
    fsops.setNoReplaceMoveTestHooks({
      nativeRename: async (_source, _target, mode) => {
        if (mode === "rename") throw new fsops.NoReplaceRenameUnsupportedError("EOPNOTSUPP");
      },
      afterLink: async (partial, placed) => {
        if (change === "extra link") await fsp.link(placed, path.join(root, "foreign-link.flac"));
        else if (change === "same-byte target replacement") {
          await rename(placed, path.join(root, "held-target.flac"));
          await writeFile(placed, "original synthetic bytes");
        } else if (change === "same-byte partial replacement") {
          await rename(partial, path.join(root, "held-partial.flac"));
          await writeFile(partial, "original synthetic bytes");
        } else if (change === "changed bytes") {
          await writeFile(placed, "changed synthetic bytes!");
        } else allowed = false;
      },
    });
    const { plan, executor } = await prepared("copy", { verifyTarget: async () => allowed });
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
    expect((await fsp.lstat(partialPathFor(target))).isFile()).toBe(true);
    expect((await fsp.lstat(target)).isFile()).toBe(true);
    if (change !== "changed bytes") {
      expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
      expect(await readFile(partialPathFor(target), "utf8")).toBe("original synthetic bytes");
    }
  });

  it("does not adopt a same-byte replacement partial after its copy", async () => {
    let replaced = false;
    const { plan, executor } = await prepared("copy", {
      guardJournalWrite: async (trx) => {
        const copied = await trx
          .selectFrom("file_operations")
          .select("state")
          .where("kind", "=", "copy")
          .executeTakeFirst();
        if (copied?.state === "done" && !replaced) {
          replaced = true;
          await rename(partialPathFor(target), path.join(root, "owned-copy.flac"));
          await writeFile(partialPathFor(target), "original synthetic bytes");
        }
      },
    });
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(replaced).toBe(true);
    expect(await readFile(partialPathFor(target), "utf8")).toBe("original synthetic bytes");
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves a final occupant appearing at partial placement", async () => {
    let injected = false;
    const { plan, executor } = await prepared("copy", {
      beforeMoveRename: async (from, to) => {
        expect(from).toBe(partialPathFor(target));
        expect(to).toBe(target);
        injected = true;
        await writeFile(target, "late sentinel");
      },
    });
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(injected).toBe(true);
    expect(await readFile(target, "utf8")).toBe("late sentinel");
    expect(await readFile(partialPathFor(target), "utf8")).toBe("original synthetic bytes");
  });

  it("retains a corrupt copied artifact without retry or deletion", async () => {
    let corrupted = false;
    const { plan, executor } = await prepared("copy", {
      guardJournalWrite: async (trx) => {
        const copied = await trx
          .selectFrom("file_operations")
          .select("state")
          .where("kind", "=", "copy")
          .executeTakeFirst();
        if (copied?.state === "done" && !corrupted) {
          corrupted = true;
          await writeFile(partialPathFor(target), "corrupt retained bytes");
        }
      },
    });
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(await readFile(partialPathFor(target), "utf8")).toBe("corrupt retained bytes");
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_operations")
          .select("attempt")
          .where("kind", "=", "copy")
          .executeTakeFirstOrThrow()
      ).attempt
    ).toBe(1);
  });

  it("does not reuse its ownership map on a second execute", async () => {
    const { plan, executor } = await prepared();
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
  });

  it("preserves an occupied strict reflink target without pathname copy fallback", async () => {
    await writeFile(target, "reflink sentinel");
    const copy = vi.spyOn(fsp, "copyFile");
    await expect(reflink(source, target, true)).rejects.toThrow();
    expect(copy).not.toHaveBeenCalled();
    expect(await readFile(target, "utf8")).toBe("reflink sentinel");
    expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
  });

  it("preserves legacy nonexclusive reflink dispatch", async () => {
    const copy = vi.spyOn(fsp, "copyFile").mockResolvedValue(undefined);
    await reflink(source, target);
    expect(copy).toHaveBeenCalledWith(
      source,
      target,
      constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL
    );
  });

  it.skipIf(process.platform === "linux")(
    "refuses unsupported strict clone before creating an output",
    async () => {
      await expect(reflink(source, target, true)).rejects.toBeInstanceOf(
        fsops.ReflinkUnsupportedError
      );
      await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
    }
  );

  it.skipIf(process.platform !== "linux")(
    "returns native Linux destination descriptor proof when FICLONE is supported",
    async (context) => {
      let proof: fsops.SourceObjectIdentity | void;
      try {
        proof = await reflink(source, target, true);
      } catch (error) {
        // Unsupported filesystems retain the exclusively created output; never emulate a clone.
        const stderr = (error as { cause?: { stderr?: string } }).cause?.stderr ?? "";
        if (error instanceof fsops.ReflinkUnsupportedError && /\[Errno (18|25|95)\]/.test(stderr)) {
          expect((await readFile(target)).length).toBe(0);
          context.skip("Fixture filesystem does not support FICLONE");
        }
        throw error;
      }
      expect(proof).toBeDefined();
      const snapshot = await sourceContentSnapshot(target, proof!);
      expect(snapshot.identity).toEqual(proof);
      expect(snapshot.sha256).toBe((await sourceContentSnapshot(source)).sha256);
    }
  );

  async function descriptorClone(from: string, to: string): Promise<fsops.SourceObjectIdentity> {
    const output = await fsp.open(to, "wx");
    try {
      await output.writeFile(await readFile(from));
      await output.sync();
      const identity = await output.stat({ bigint: true });
      return {
        deviceId: String(identity.dev),
        inode: String(identity.ino),
        type: "file",
        sizeBytes: Number(identity.size),
        linkCount: Number(identity.nlink),
      };
    } finally {
      await output.close();
    }
  }

  it("refuses a same-byte reflink replacement before clone proof returns", async () => {
    const clone = vi.spyOn(fsops, "reflink").mockImplementation(async (from, to) => {
      const created = await descriptorClone(from, to);
      await rename(to, path.join(root, "owned-clone.flac"));
      await writeFile(to, await readFile(from));
      return created;
    });
    const { plan, executor } = await prepared("reflink");
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(clone).toHaveBeenCalled();
    expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
    expect(await readFile(path.join(root, "owned-clone.flac"), "utf8")).toBe(
      "original synthetic bytes"
    );
    const steps = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
    expect(steps.some((step) => step.expected.includes("targetReceipt"))).toBe(false);
  });

  it("accepts strict reflink output bound to the returned descriptor proof", async () => {
    vi.spyOn(fsops, "reflink").mockImplementation(descriptorClone);
    const { plan, executor } = await prepared("reflink");
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(await readFile(target, "utf8")).toBe("original synthetic bytes");
  });

  it("retains a hardlink whose full-byte verification fails", async () => {
    const link = fsp.link.bind(fsp);
    vi.spyOn(fsp, "link").mockImplementation(async (from, to) => {
      await link(from, to);
      await writeFile(to, "changed synthetic bytes");
    });
    const { plan, executor } = await prepared("hardlink");
    expect((await executor.execute(plan.id)).status).not.toBe("completed");
    expect(await readFile(target, "utf8")).toBe("changed synthetic bytes");
    const steps = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
    expect(steps.some((step) => step.expected.includes("targetReceipt"))).toBe(false);
  });

  it("provides descriptor identity before copying and retains a failed exclusive output", async () => {
    let created = false;
    await expect(
      copyToPartial(source, target, {
        cleanupExisting: false,
        onCreated: (identity) => {
          created = true;
          expect(identity.type).toBe("file");
          expect(identity.sizeBytes).toBe(0);
          throw new Error("fixture stop before writes");
        },
      })
    ).rejects.toThrow("fixture stop before writes");
    expect(created).toBe(true);
    expect((await readFile(partialPathFor(target))).length).toBe(0);
  });

  it.runIf(process.platform === "linux")(
    "persists exclusive stage ownership before bytes and retains the exact placed descriptor",
    async () => {
      let owned: FileHandle | undefined;
      const captured = vi.fn(async (artifact: FreshArtifactCreation) => {
        owned = artifact.handle;
        expect(artifact.path).toBe(partialPathFor(target));
        expect(artifact.identity.sizeBytes).toBe(0);
        expect((await readFile(artifact.path)).length).toBe(0);
        await ctx.handle.db
          .insertInto("app_settings")
          .values({
            key: "fixture.stage-ownership",
            value: JSON.stringify(artifact.identity),
            updated_at: nowIso(),
          })
          .execute();
      });
      try {
        const { plan, executor } = await prepared("copy", { onFreshArtifactCreated: captured });
        const report = await executor.execute(plan.id);
        expect(report.status, report.reason).toBe("completed");
        expect(captured).toHaveBeenCalledTimes(1);
        expect(captured.mock.calls[0]![0].planId).toBe(plan.id);
        expect(
          await ctx.handle.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "fixture.stage-ownership")
            .executeTakeFirst()
        ).toBeDefined();
        expect(owned).toBeDefined();
        const retained = await owned!.stat({ bigint: true });
        const placed = await fsp.stat(target, { bigint: true });
        expect(retained.ino).toBe(placed.ino);
        expect(retained.dev).toBe(placed.dev);
        expect(retained.ino).not.toBe((await fsp.stat(source, { bigint: true })).ino);
        expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
      } finally {
        await owned?.close();
      }
    }
  );

  it.runIf(process.platform === "linux")(
    "keeps zero-byte evidence and closes its descriptor after rejected ownership persistence",
    async () => {
      let owned: FileHandle | undefined;
      const captured = vi.fn(async (artifact: FreshArtifactCreation) => {
        owned = artifact.handle;
        throw new Error("fixture stage-ownership refusal");
      });
      const { plan, executor } = await prepared("copy", { onFreshArtifactCreated: captured });
      expect((await executor.execute(plan.id)).status).not.toBe("completed");
      expect(captured).toHaveBeenCalledTimes(1);
      expect((await readFile(partialPathFor(target))).length).toBe(0);
      await expect(owned!.stat()).rejects.toThrow();
      await expect(readFile(target)).rejects.toThrow();
      expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
    }
  );

  it.each([
    ["non-fresh copy", "copy", false],
    ["hardlink", "hardlink", true],
    ["move", "move", true],
  ] as const)(
    "holds descriptor retention for %s before filesystem authorization",
    async (_name, strategy, fresh) => {
      const captured = vi.fn(),
        authorizeWrite = vi.fn(testWriteAuthorizer());
      const { plan, executor } = await prepared(strategy, {
        requireFreshArtifacts: fresh,
        authorizeWrite,
        onFreshArtifactCreated: captured,
      });
      expect((await executor.execute(plan.id)).status).not.toBe("completed");
      expect(authorizeWrite).not.toHaveBeenCalled();
      expect(captured).not.toHaveBeenCalled();
      await expect(readFile(target)).rejects.toThrow();
      expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
    }
  );
  it.runIf(process.platform !== "linux")(
    "holds unsupported retained-descriptor placement before authorizing filesystem effects",
    async () => {
      const captured = vi.fn(),
        authorizeWrite = vi.fn(testWriteAuthorizer());
      const { plan, executor } = await prepared("copy", {
        authorizeWrite,
        onFreshArtifactCreated: captured,
      });
      expect(await executor.execute(plan.id)).toMatchObject({
        status: "needs_review",
        reason: "Descriptor-owned staged placement is supported only on Linux",
      });
      expect(authorizeWrite).not.toHaveBeenCalled();
      expect(captured).not.toHaveBeenCalled();
      await expect(readFile(partialPathFor(target))).rejects.toThrow();
      await expect(readFile(target)).rejects.toThrow();
      expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
    }
  );
});
