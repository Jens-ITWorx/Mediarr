import { mkdtemp, mkdir, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { ImportExecutor } from "./executor.js";
import { planImport } from "./plan.js";
import { captureTargetContainment } from "./target-containment.js";
import { testWriteAuthorizer } from "./testing.js";
import { ensureReviewedTargetDirectory } from "./reviewed-directory.js";

describe("reviewed target directory creation", () => {
  for (const scenario of [
    "create",
    "denied",
    "parent-swap",
    "detached-parent",
    "root-swap",
    "symlink",
    "wrong-root",
  ] as const)
    it.skipIf(process.platform !== "linux")(
      `native no-follow directory creation: ${scenario}`,
      async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "mediarr-reviewed-directory-"));
        try {
          const root = path.join(dir, "library"),
            outside = path.join(dir, "outside");
          const parent = path.join(root, "artist"),
            target = path.join(parent, "album", "track.flac");
          await mkdir(parent, { recursive: true });
          await mkdir(outside);
          const evidence = await captureTargetContainment(root, target);
          if (scenario === "wrong-root") evidence.rootInode = "0";
          if (scenario === "symlink") await symlink(outside, path.join(parent, "album"), "dir");
          const beforeCreate = vi.fn(async () => {
            if (scenario === "denied") throw new Error("Synthetic authority refusal");
            if (scenario === "parent-swap") {
              await rename(parent, path.join(root, "old-artist"));
              await symlink(outside, parent, "dir");
            }
            if (scenario === "detached-parent") {
              await rename(parent, path.join(outside, "moved-artist"));
              await mkdir(parent);
            }
            if (scenario === "root-swap") {
              await rename(root, path.join(dir, "old-library"));
              await symlink(outside, root, "dir");
            }
          });
          const creation = ensureReviewedTargetDirectory(evidence, beforeCreate);
          if (scenario === "create") {
            await creation;
            expect(beforeCreate).toHaveBeenCalledOnce();
            expect(await readdir(path.dirname(target))).toEqual([]);
            await ensureReviewedTargetDirectory(evidence, beforeCreate);
            expect(beforeCreate).toHaveBeenCalledOnce();
          } else {
            await expect(creation).rejects.toThrow();
            if (scenario === "wrong-root" || scenario === "symlink")
              expect(beforeCreate).not.toHaveBeenCalled();
          }
          expect(await readdir(outside)).toEqual(
            scenario === "detached-parent" ? ["moved-artist"] : []
          );
          if (scenario === "detached-parent")
            expect(await readdir(path.join(outside, "moved-artist"))).toEqual([]);
        } finally {
          if (
            path.dirname(dir) !== tmpdir() ||
            !path.basename(dir).startsWith("mediarr-reviewed-directory-")
          )
            throw new Error("Unsafe fixture cleanup");
          await rm(dir, { recursive: true, force: true });
        }
      }
    );
  it.skipIf(process.platform === "linux")(
    "refuses unsupported platforms before authorization or directory creation",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "mediarr-reviewed-directory-"));
      try {
        const target = path.join(dir, "artist", "album", "track.flac");
        const evidence = await captureTargetContainment(dir, target);
        const authorization = vi.fn();
        await expect(ensureReviewedTargetDirectory(evidence, authorization)).rejects.toThrow(
          "requires Linux"
        );
        expect(authorization).not.toHaveBeenCalled();
        expect(await readdir(dir)).toEqual([]);
      } finally {
        if (
          path.dirname(dir) !== tmpdir() ||
          !path.basename(dir).startsWith("mediarr-reviewed-directory-")
        )
          throw new Error("Unsafe fixture cleanup");
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
  it("never follows a replaced parent after the caller's final containment check", async () => {
    const ctx = await createSqliteTestDb();
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-reviewed-directory-"));
    try {
      const root = path.join(dir, "library"),
        parent = path.join(root, "artist");
      const outside = path.join(dir, "outside"),
        moved = path.join(root, "original-artist");
      await mkdir(parent, { recursive: true });
      await mkdir(outside);
      const source = path.join(dir, "source.flac"),
        target = path.join(parent, "album", "track.flac");
      await writeFile(source, "Synthetic unchanged Music track");
      const containment = await captureTargetContainment(root, target);
      const plan = await planImport({
        files: [{ sourcePath: source, targetPath: target, role: "media" }],
        policy: { preferHardlink: false, allowReflink: false, allowMove: false },
        preserveSource: true,
      });
      let swapped = false;
      const verifyTarget = vi.fn(async () => {
        if (!swapped) {
          swapped = true;
          await rename(parent, moved);
          await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
        }
        return true;
      });
      const executor = new ImportExecutor(ctx.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
        directoryContainment: containment,
        verifyTarget,
      });
      await executor.createPlan(plan);
      expect((await executor.execute(plan.id)).status).not.toBe("completed");
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await ctx.cleanup();
      if (
        path.dirname(dir) !== tmpdir() ||
        !path.basename(dir).startsWith("mediarr-reviewed-directory-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(dir, { recursive: true, force: true });
    }
  });
});
