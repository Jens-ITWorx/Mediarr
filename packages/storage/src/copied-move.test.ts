import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, lstat, rename, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, testDialects } from "@mediarr/database/testing";
import * as mounts from "./mount-boundary.js";
import * as topology from "./topology.js";
import * as fsops from "./fsops.js";
import { planImport, isCopiedMove } from "./plan.js";
import { ImportExecutor, importOperationsForPlan, SimulatedCrashError } from "./executor.js";
import { readCompletedImportReceipt } from "./import-journal-proof.js";
import { musicImportPlanSchema } from "./music-rename-proof.js";
import { testWriteAuthorizer } from "./testing.js";

afterEach(() => vi.restoreAllMocks());

async function fixture(create = createSqliteTestDb) {
  const context = await create(), root = await mkdtemp(path.join(tmpdir(), "mediarr-copied-move-"));
  const source = path.join(root, "source", "source.epub"), target = path.join(root, "library", "target.epub");
  await mkdir(path.dirname(source)); await mkdir(path.dirname(target));
  const bytes = Buffer.from("synthetic complete EPUB placement evidence");
  await writeFile(source, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const observe = vi.spyOn(mounts, "observeMountContext").mockImplementation(async (file, kind, expected) => {
    const stat = await lstat(file, { bigint: true });
    const current = { deviceId: String(stat.dev), inode: String(stat.ino) };
    if (expected && (current.deviceId !== expected.deviceId || current.inode !== expected.inode)) return null;
    return { ...current, key: kind === "file" ? "namespace:source-mount" : "namespace:target-mount" };
  });
  const plan = await planImport({ files: [{ sourcePath: source, targetPath: target, role: "media", sourceContentSha256: sha256 }],
    probeCapabilities: false, policy: { preferHardlink: true, allowReflink: true, allowMove: true }, preserveSource: false });
  plan.captureTargetIdentity = true; plan.files[0]!.sourceLinkCount = 1;
  return { db: context.handle.db, root, source, target, bytes, sha256, plan, observe,
    cleanup: async () => { await context.cleanup(); await rm(root, { recursive: true, force: true }); } };
}

it("keeps physical crossDevice and legacy move semantics separate from copied-move intent", () => {
  expect(isCopiedMove({ strategy: "move", crossDevice: false })).toBe(false);
  expect(isCopiedMove({ strategy: "move", crossDevice: true })).toBe(true);
  expect(isCopiedMove({ strategy: "move", crossDevice: false, moveMode: "copy-verify-retire" })).toBe(true);
  expect(isCopiedMove({ strategy: "copy", crossDevice: false })).toBe(false);
});

describe.runIf(process.platform === "linux").each(await testDialects())("same-device VFS mount boundary [$name]", ({ create }) => {
  it("persists explicit copied move steps and device-based byte reservation; resumes without guessing the original inode", async () => {
    const f = await fixture(create);
    try {
      const file = f.plan.files[0]!;
      expect(file.sourceDevice).toBe(file.targetDevice);
      expect(file).toMatchObject({ strategy: "move", crossDevice: false, moveMode: "copy-verify-retire" });
      expect(f.plan.requiredBytes).toBe(f.bytes.length);
      expect(f.plan.volumeReservations).toEqual([{ deviceId: file.targetDevice, volumeRoot: path.dirname(f.target), bytes: f.bytes.length }]);
      expect(musicImportPlanSchema.parse(f.plan).files[0]!.moveMode).toBe("copy-verify-retire");
      expect(importOperationsForPlan(f.plan).map(s => s.kind)).toEqual(["mkdir", "copy", "verify", "place", "verify", "unlink"]);
      const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer(), failpoint: { stepIndex: 4, when: "after-mark" } });
      await executor.createPlan(f.plan);
      await expect(executor.execute(f.plan.id)).rejects.toThrow(SimulatedCrashError);
      expect(await readFile(f.source)).toEqual(f.bytes); expect(await readFile(f.target)).toEqual(f.bytes);
      expect(String((await lstat(f.target, { bigint: true })).ino)).not.toBe(file.sourceInode);
      expect((await new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }).execute(f.plan.id)).status).toBe("completed");
      await expect(lstat(f.source)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readCompletedImportReceipt(f.db, f.plan)).inode).not.toBe(file.sourceInode);
    } finally { await f.cleanup(); }
  });

  it("preserves a replacement source after interruption rather than consuming it as the reviewed source", async () => {
    const f = await fixture(create);
    try {
      const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer(), failpoint: { stepIndex: 4, when: "after-mark" } });
      await executor.createPlan(f.plan); await expect(executor.execute(f.plan.id)).rejects.toThrow(SimulatedCrashError);
      await rename(f.source, path.join(f.root, "retained-original")); await writeFile(f.source, f.bytes);
      expect((await new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }).execute(f.plan.id)).status).toBe("needs_review");
      expect(await readFile(f.source)).toEqual(f.bytes); expect(await readFile(f.target)).toEqual(f.bytes);
    } finally { await f.cleanup(); }
  });

  it("refuses a pending legacy direct move when current mount suitability is no longer proven", async () => {
    const f = await fixture(create);
    try {
      delete f.plan.files[0]!.moveMode; f.plan.requiredBytes = 0; f.plan.volumeReservations = [];
      expect(importOperationsForPlan(f.plan).map(s => s.kind)).toEqual(["mkdir", "place", "verify"]);
      vi.spyOn(mounts, "directPlacementMountsMatch").mockResolvedValue(false);
      const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() });
      await executor.createPlan(f.plan);
      expect(await executor.execute(f.plan.id)).toMatchObject({ status: "needs_review" });
      expect(await readFile(f.source)).toEqual(f.bytes); await expect(lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await f.cleanup(); }
  });
});

it.runIf(process.platform === "linux")("copies a seeding source across same-device mounts without a source-link probe or a disguised hardlink step", async () => {
  const f = await fixture();
  try {
    const plan = await planImport({ files: [{ sourcePath: f.source, targetPath: f.target, role: "media" }],
      probeCapabilities: false, policy: { preferHardlink: true, allowReflink: true, allowMove: false }, preserveSource: true });
    expect(plan.files[0]).toMatchObject({ strategy: "copy", crossDevice: false });
    expect(plan.requiredBytes).toBe(f.bytes.length);
    expect(importOperationsForPlan(plan).map(s => s.kind)).not.toContain("hardlink");
    const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }); await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(await readFile(f.source)).toEqual(f.bytes); expect(await readFile(f.target)).toEqual(f.bytes);
    expect((await lstat(f.source)).nlink).toBe(1);
  } finally { await f.cleanup(); }
});

it.runIf(process.platform === "linux")("uses conservative copy for unknown mount observations and partitions per-plan target probes", async () => {
  const f = await fixture();
  try {
    f.observe.mockResolvedValue(null);
    const unknown = await planImport({ files: [{ sourcePath: f.source, targetPath: f.target }],
      probeCapabilities: false, policy: { preferHardlink: true, allowReflink: true, allowMove: false }, preserveSource: true });
    expect(unknown.files[0]!.strategy).toBe("copy");
    expect(unknown.requiredBytes).toBe(f.bytes.length);
    f.observe.mockImplementation(async (file) => { const stat = await lstat(file, { bigint: true });
      return { key: "namespace:target", deviceId: String(stat.dev), inode: String(stat.ino) }; });
    const other = path.join(f.root, "second-mount"); await mkdir(other);
    const probe = vi.spyOn(topology, "probeDirectory");
    await planImport({ files: [{ sourcePath: f.source, targetPath: f.target }, { sourcePath: f.source, targetPath: path.join(other, "second.epub") }],
      policy: { preferHardlink: true, allowReflink: false, allowMove: false }, preserveSource: true });
    expect(probe.mock.calls.map(([dir]) => dir).sort()).toEqual([path.dirname(f.target), other].sort());
    expect(topology.cachedDeviceProbe(f.plan.files[0]!.targetDevice, path.dirname(f.target), "namespace:other-mount")).toBeNull();
  } finally { await f.cleanup(); }
});

it.runIf(process.platform === "linux")("retains completed legacy atomic-move receipt validity after mount observations become unavailable", async () => {
  const f = await fixture();
  try {
    delete f.plan.files[0]!.moveMode; f.plan.requiredBytes = 0; f.plan.volumeReservations = [];
    const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(f.plan); expect((await executor.execute(f.plan.id)).status).toBe("completed");
    vi.spyOn(mounts, "directPlacementMountsMatch").mockResolvedValue(false);
    expect((await readCompletedImportReceipt(f.db, f.plan)).inode).toBe(f.plan.files[0]!.sourceInode);
  } finally { await f.cleanup(); }
});

it.runIf(process.platform === "linux")("selects a proven same-device reflink across distinct mounts and never converts a failed clone into a hidden copy", async () => {
  const f = await fixture();
  try {
    const directory = path.dirname(f.target);
    const stat = await lstat(directory, { bigint: true });
    vi.spyOn(topology, "probeDirectory").mockResolvedValue({ path: directory, exists: true, readable: true, writable: true,
      deviceId: String(stat.dev), mountContext: "namespace:target-mount", supportsHardlink: true, supportsReflink: true,
      supportsAtomicRename: true, supportsNoReplacePlacement: true, supportsSymlink: null, caseSensitive: true,
      freeBytes: 1_000_000, totalBytes: 2_000_000, filesystemType: "btrfs", warnings: [] });
    const plan = await planImport({ files: [{ sourcePath: f.source, targetPath: f.target, role: "media" }],
      policy: { preferHardlink: true, allowReflink: true, allowMove: true }, preserveSource: true });
    expect(plan.files[0]).toMatchObject({ strategy: "reflink", crossDevice: false });
    expect(plan.files[0]!.moveMode).toBeUndefined(); expect(plan.requiredBytes).toBe(0); expect(plan.volumeReservations).toEqual([]);
    expect(importOperationsForPlan(plan).map(s => s.kind)).toEqual(["mkdir", "reflink", "verify"]);
    const clone = vi.spyOn(fsops, "reflink").mockRejectedValue(new fsops.ReflinkUnsupportedError(new Error("synthetic unsupported clone")));
    const copy = vi.spyOn(fsops, "copyToPartial");
    vi.spyOn(mounts, "directPlacementMountsMatch").mockResolvedValue(false);
    const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }); await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("failed"); expect(clone).toHaveBeenCalledOnce(); expect(copy).not.toHaveBeenCalled();
    expect(await readFile(f.source)).toEqual(f.bytes); await expect(lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
    // Missing source mount observation likewise does not remove measured same-filesystem clone support.
    f.observe.mockImplementation(async (file, kind) => { if (kind === "file") return null;
      const current = await lstat(file, { bigint: true }); return { key: "namespace:target-mount", deviceId: String(current.dev), inode: String(current.ino) }; });
    const unknown = await planImport({ files: [{ sourcePath: f.source, targetPath: f.target }],
      policy: { preferHardlink: true, allowReflink: true, allowMove: false }, preserveSource: true });
    expect(unknown.files[0]!.strategy).toBe("reflink"); expect(unknown.requiredBytes).toBe(0);
  } finally { await f.cleanup(); }
});
