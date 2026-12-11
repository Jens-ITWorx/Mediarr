import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { ImportExecutor } from "./executor.js";
import { planImport } from "./plan.js";
import { sourceContentSnapshot } from "./fsops.js";
import { captureTargetContainment } from "./target-containment.js";
import { testWriteAuthorizer } from "./testing.js";
import * as capacity from "./capacity.js";

describe.each(await testDialects())("cross-device mount preflight [$name]", ({ create }) => {
  it.each(["source", "target"])(
    "refuses unsupported %s before any journal transition or copy",
    async (side) => {
      const ctx = await create();
      const root = await mkdtemp(path.join(tmpdir(), "mediarr-relocation-preflight-"));
      try {
        const sourceRoot = path.join(root, "source"),
          targetRoot = path.join(root, "target");
        await mkdir(sourceRoot);
        await mkdir(targetRoot);
        const sourcePath = path.join(sourceRoot, "original.mkv"),
          targetPath = path.join(targetRoot, "copied.mkv");
        await writeFile(sourcePath, "synthetic preflight source");
        const plan = await planImport({
          files: [
            {
              sourcePath,
              targetPath,
              role: "media",
              sourceContentSha256: (await sourceContentSnapshot(sourcePath)).sha256,
            },
          ],
          policy: { preferHardlink: false, allowReflink: false, allowMove: true },
          preserveSource: false,
          probeCapabilities: false,
        });
        plan.captureTargetIdentity = true;
        plan.files[0]!.crossDevice = true;
        plan.files[0]!.sourceLinkCount = 1;
        const authorizeWrite = vi.fn(testWriteAuthorizer());
        const executor = new ImportExecutor(ctx.handle.db, {
          authorizeWrite,
          reviewedCrossDeviceMoves: [
            {
              sourcePath,
              targetPath,
              sourceContainment: await captureTargetContainment(sourceRoot, sourcePath),
              targetContainment: await captureTargetContainment(targetRoot, targetPath),
            },
          ],
        });
        await executor.createPlan(plan);
        const before = await ctx.handle.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", plan.id)
          .orderBy("step_index")
          .execute();
        vi.spyOn(capacity, "observeMountFilesystem").mockImplementation(async (dir) => {
          const unsupported = dir === (side === "source" ? sourceRoot : targetRoot);
          return unsupported
            ? { type: "fuse.shfs", source: "shfs", pooled: true }
            : { type: "ext4", source: "/dev/local", pooled: false };
        });
        expect(await executor.execute(plan.id)).toMatchObject({
          status: "needs_review",
          reason: `CROSS_DEVICE_${side.toUpperCase()}_FILESYSTEM_UNSUPPORTED`,
        });
        expect(authorizeWrite).not.toHaveBeenCalled();
        expect(
          await ctx.handle.db
            .selectFrom("file_operations")
            .selectAll()
            .where("plan_id", "=", plan.id)
            .orderBy("step_index")
            .execute()
        ).toEqual(before);
        expect(
          await ctx.handle.db
            .selectFrom("space_reservations")
            .selectAll()
            .where("plan_id", "=", plan.id)
            .execute()
        ).toEqual([]);
        expect(await readFile(sourcePath, "utf8")).toBe("synthetic preflight source");
        expect(await readdir(targetRoot)).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        await ctx.cleanup();
        if (!path.basename(root).startsWith("mediarr-relocation-preflight-"))
          throw new Error("Unsafe fixture cleanup");
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});
