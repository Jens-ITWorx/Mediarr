import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  relocationFilesystemEligibility,
  reviewedRelocationSupport,
} from "./relocation-support.js";
import { mountFilesystem } from "./capacity.js";

let root: string | undefined;
afterEach(async () => {
  if (root) {
    if (!path.basename(root).startsWith("mediarr-relocation-support-"))
      throw new Error("Unsafe fixture cleanup");
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

it("refuses shfs/FUSE, remote and unknown mount support without a write probe", () => {
  for (const type of ["fuse.shfs", "fuse", "fuse.sshfs", "nfs4", "cifs", "zfs"])
    expect(relocationFilesystemEligibility({ type, source: "mount", pooled: false })).toBe(
      "unsupported"
    );
  expect(relocationFilesystemEligibility(null)).toBe("unknown");
  expect(relocationFilesystemEligibility({ type: "ext4", source: "shfs", pooled: true })).toBe(
    "unsupported"
  );
  for (const type of ["ext4", "xfs", "btrfs", "tmpfs", "overlay"])
    expect(relocationFilesystemEligibility({ type, source: "mount", pooled: false })).toBe(
      "eligible"
    );
});

it("resolves both source and future-target parents and refuses either unsupported side", async () => {
  root = await mkdtemp(path.join(tmpdir(), "mediarr-relocation-support-"));
  const source = path.join(root, "source"),
    target = path.join(root, "target");
  await mkdir(source);
  await mkdir(target);
  const files = [
    {
      sourcePath: path.join(source, "file.mkv"),
      targetPath: path.join(target, "future", "file.mkv"),
    },
  ];
  const local = { type: "ext4", source: "/dev/local", pooled: false };
  const pooled = { type: "fuse.shfs", source: "shfs", pooled: true };
  expect(
    await reviewedRelocationSupport(files, async (dir) => (dir === source ? pooled : local))
  ).toBe("CROSS_DEVICE_SOURCE_FILESYSTEM_UNSUPPORTED");
  expect(
    await reviewedRelocationSupport(files, async (dir) => (dir === target ? pooled : local))
  ).toBe("CROSS_DEVICE_TARGET_FILESYSTEM_UNSUPPORTED");
  expect(
    await reviewedRelocationSupport(files, async (dir) => (dir === target ? null : local))
  ).toBe("CROSS_DEVICE_TARGET_FILESYSTEM_UNKNOWN");
  expect(await reviewedRelocationSupport(files, async () => local)).toBeNull();
});

it("retains source/type classification through container remaps and nested mount boundaries", () => {
  const mounts = "shfs /data fuse rw 0 0\n/dev/local /data/direct ext4 rw 0 0\n";
  expect(relocationFilesystemEligibility(mountFilesystem("/data/media/file", mounts))).toBe(
    "unsupported"
  );
  expect(relocationFilesystemEligibility(mountFilesystem("/data/direct/file", mounts))).toBe(
    "eligible"
  );
  expect(relocationFilesystemEligibility(mountFilesystem("/database/file", mounts))).toBe(
    "unknown"
  );
});
