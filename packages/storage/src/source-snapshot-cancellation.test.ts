import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { sourceContentSnapshot } from "./fsops.js";
import * as fsops from "./fsops.js";
import { ImportExecutor } from "./executor.js";
import { planImport } from "./plan.js";
import { testWriteAuthorizer } from "./testing.js";

it("cancels before opening a source object", async () => {
  const controller = new AbortController();
  controller.abort();
  const open = vi.spyOn(fs, "open");
  try {
    await expect(
      sourceContentSnapshot("nonexistent-synthetic.flac", undefined, controller.signal)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it("stops between real-file chunks and closes the opened descriptor without returning a digest", async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "mediarr-snapshot-cancel-"));
  const file = path.join(dir, "synthetic.flac");
  await fs.writeFile(file, Buffer.alloc(3 * 1024 * 1024, 1));
  const handle = await fs.open(file, "r");
  const controller = new AbortController();
  const read = vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
    const result = await handle.read(buffer, offset, length, position);
    controller.abort();
    return result;
  });
  const close = vi.fn(() => handle.close());
  const open = vi
    .spyOn(fs, "open")
    .mockResolvedValue({ stat: handle.stat.bind(handle), read, close } as unknown as FileHandle);
  try {
    await expect(sourceContentSnapshot(file, undefined, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    open.mockRestore();
    if (!close.mock.calls.length) await handle.close();
    if (
      path.dirname(dir) !== path.resolve(tmpdir()) ||
      !path.basename(dir).startsWith("mediarr-snapshot-cancel-")
    )
      throw new Error("Unsafe fixture cleanup");
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("journal execution cancellation", () => {
  async function fixture() {
    const ctx = await createSqliteTestDb();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "mediarr-journal-cancel-"));
    const source = path.join(dir, "original.flac");
    const target = path.join(dir, "stage", "derived.flac");
    await fs.writeFile(source, Buffer.alloc(3 * 1024 * 1024, 7));
    const original = await sourceContentSnapshot(source);
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, sourceContentSha256: original.sha256 }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
      probeCapabilities: false,
    });
    plan.captureTargetIdentity = true;
    const controller = new AbortController();
    const authorizeWrite = vi.fn(testWriteAuthorizer());
    const executor = new ImportExecutor(ctx.handle.db, {
      authorizeWrite,
      requireFreshArtifacts: true,
      signal: controller.signal,
    });
    await executor.createPlan(plan);
    return {
      ctx,
      source,
      target,
      original,
      plan,
      controller,
      authorizeWrite,
      executor,
      cleanup: async () => {
        vi.restoreAllMocks();
        await ctx.cleanup();
        if (
          path.dirname(dir) !== path.resolve(tmpdir()) ||
          !path.basename(dir).startsWith("mediarr-journal-cancel-")
        )
          throw new Error("Unsafe fixture cleanup");
        await fs.rm(dir, { recursive: true, force: true });
      },
    };
  }

  it("refuses pre-cancelled execution before authorization or filesystem effects", async () => {
    const f = await fixture();
    try {
      f.controller.abort();
      const outcome = await f.executor.execute(f.plan.id).catch((error: unknown) => error);
      expect(f.authorizeWrite).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ name: "AbortError" });
      await expect(fs.stat(path.dirname(f.target))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await sourceContentSnapshot(f.source)).sha256).toBe(f.original.sha256);
    } finally {
      await f.cleanup();
    }
  });

  it("stops the real source verification between chunks without misclassifying abort as source drift", async () => {
    const f = await fixture();
    const handle = await fs.open(f.source, "r");
    const read = vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
      const result = await handle.read(buffer, offset, length, position);
      f.controller.abort();
      return result;
    });
    const close = vi.fn(() => handle.close());
    vi.spyOn(fs, "open").mockResolvedValueOnce({
      stat: handle.stat.bind(handle),
      read,
      close,
    } as unknown as FileHandle);
    try {
      const outcome = await f.executor.execute(f.plan.id).catch((error: unknown) => error);
      expect(read).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ name: "AbortError" });
      await expect(fs.stat(path.dirname(f.target))).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await f.ctx.handle.db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", f.plan.id)
          .executeTakeFirstOrThrow()
      ).toEqual({ status: "planned" });
    } finally {
      if (!close.mock.calls.length) await handle.close();
      await f.cleanup();
    }
  });

  it("retains the real placed object and receipt after cancellation, then recovers without another placement", async () => {
    const f = await fixture();
    const actualMove = fsops.verifiedMove;
    const move = vi.spyOn(fsops, "verifiedMove").mockImplementation(async (...args) => {
      const placed = await actualMove(...args);
      f.controller.abort();
      return placed;
    });
    const copy = vi.spyOn(fsops, "copyToPartial");
    try {
      const report = await f.executor.execute(f.plan.id);
      expect(move).toHaveBeenCalledTimes(1);
      expect(report.status).not.toBe("completed");
      expect((await sourceContentSnapshot(f.source)).sha256).toBe(f.original.sha256);
      const placed = await sourceContentSnapshot(f.target);
      expect(placed.sha256).toBe(f.original.sha256);
      expect(placed.identity.inode).not.toBe(f.original.identity.inode);
      const placeStep = await f.ctx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", f.plan.id)
        .where("kind", "=", "place")
        .executeTakeFirstOrThrow();
      const receipt = JSON.parse(placeStep.expected).targetReceipt;
      expect(receipt).toMatchObject({ ...placed.identity, sha256: f.original.sha256 });
      expect(placeStep.state).not.toBe("done");
      expect(
        (
          await f.ctx.handle.db
            .selectFrom("import_plans")
            .select("status")
            .where("id", "=", f.plan.id)
            .executeTakeFirstOrThrow()
        ).status
      ).not.toBe("completed");
      move.mockClear();
      copy.mockClear();
      const recovery = new ImportExecutor(f.ctx.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
      });
      expect((await recovery.execute(f.plan.id)).status).toBe("completed");
      expect(copy).not.toHaveBeenCalled();
      expect(move).not.toHaveBeenCalled();
      const recovered = await f.ctx.handle.db
        .selectFrom("file_operations")
        .select("expected")
        .where("id", "=", placeStep.id)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(recovered.expected).targetReceipt).toEqual(receipt);
      expect((await sourceContentSnapshot(f.target)).identity).toEqual(placed.identity);
    } finally {
      await f.cleanup();
    }
  });

  it("cancels post-placement hashing between real reads while preserving the receipt and closing the read handle", async () => {
    const f = await fixture();
    const actualMove = fsops.verifiedMove;
    const actualOpen = fs.open.bind(fs);
    let placed = false;
    let opened: FileHandle | undefined;
    let reads = 0;
    vi.spyOn(fsops, "verifiedMove").mockImplementation(async (...args) => {
      const identity = await actualMove(...args);
      placed = true;
      return identity;
    });
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await actualOpen(...args);
      if (!placed || args[0] !== f.target) return handle;
      opened = handle;
      return {
        stat: handle.stat.bind(handle),
        close: handle.close.bind(handle),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          const result = await handle.read(buffer, offset, length, position);
          reads++;
          f.controller.abort();
          return result;
        },
      } as unknown as FileHandle;
    });
    try {
      const report = await f.executor.execute(f.plan.id);
      expect(report.status).not.toBe("completed");
      expect(reads).toBe(1);
      expect(opened).toBeDefined();
      await expect(opened!.stat()).rejects.toThrow();
      vi.restoreAllMocks();
      const target = await sourceContentSnapshot(f.target);
      expect(target.sha256).toBe(f.original.sha256);
      expect((await sourceContentSnapshot(f.source)).identity).toEqual(f.original.identity);
      const step = await f.ctx.handle.db
        .selectFrom("file_operations")
        .select("expected")
        .where("plan_id", "=", f.plan.id)
        .where("kind", "=", "place")
        .executeTakeFirstOrThrow();
      expect(JSON.parse(step.expected).targetReceipt).toMatchObject({
        ...target.identity,
        sha256: target.sha256,
      });
    } finally {
      await opened?.close();
      await f.cleanup();
    }
  });

  it("refuses a same-byte replacement during recovery without rewriting the cancelled placement receipt", async () => {
    const f = await fixture();
    const actualMove = fsops.verifiedMove;
    vi.spyOn(fsops, "verifiedMove").mockImplementation(async (...args) => {
      const identity = await actualMove(...args);
      f.controller.abort();
      return identity;
    });
    try {
      expect((await f.executor.execute(f.plan.id)).status).not.toBe("completed");
      const step = await f.ctx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", f.plan.id)
        .where("kind", "=", "place")
        .executeTakeFirstOrThrow();
      const receipt = JSON.parse(step.expected).targetReceipt;
      expect(receipt).toBeDefined();
      await fs.rename(f.target, `${f.target}.owned`);
      await fs.copyFile(f.source, f.target);
      const foreign = await sourceContentSnapshot(f.target);
      expect(foreign.sha256).toBe(f.original.sha256);
      expect(foreign.identity.inode).not.toBe(receipt.inode);
      const recovery = new ImportExecutor(f.ctx.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
      });
      expect((await recovery.execute(f.plan.id)).status).not.toBe("completed");
      const retained = await f.ctx.handle.db
        .selectFrom("file_operations")
        .select("expected")
        .where("id", "=", step.id)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(retained.expected).targetReceipt).toEqual(receipt);
      expect((await sourceContentSnapshot(f.target)).identity).toEqual(foreign.identity);
      expect((await sourceContentSnapshot(`${f.target}.owned`)).identity.inode).toBe(receipt.inode);
    } finally {
      await f.cleanup();
    }
  });
});
