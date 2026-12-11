import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  UnpackReconciliationService,
  classifyUnpackFailure,
  type RegisteredRoot,
} from "./index.js";

/**
 * Unpack reconciliation (M30 §9 × W1.5). The operator must see the whole truth — declared vs actual
 * output — and must NOT be given a way to bulk-approve output the safety layer never declared.
 */

let ctx: TestDbContext;
let tmp: string;
let roots: RegisteredRoot[];

const staging = () => path.join(tmp, "staging");

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-recon-"));
  mkdirSync(staging(), { recursive: true });
  roots = [{ id: "unpack", kind: "unpack-staging", path: staging(), writable: false }];
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedGrab(): Promise<string> {
  const grabId = randomUUID();
  await ctx.handle.db
    .insertInto("grabs")
    .values({
      id: grabId,
      release_title: "Some.Release.2024.1080p",
      status: "downloading",
      grabbed_at: new Date().toISOString(),
      correlation_id: randomUUID(),
    } as never)
    .execute();
  return grabId;
}

async function seedOperation(over: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  const grabId = await seedGrab();
  const now = new Date().toISOString();
  await ctx.handle.db
    .insertInto("unpack_operations")
    .values({
      id,
      grab_id: grabId,
      source_path: path.join(tmp, "download", "release.rar"),
      source_identity: JSON.stringify({ deviceId: "1", inode: "2", sizeBytes: 10 }),
      staging_path: staging(),
      status: "needs_review",
      device_id: "1",
      volume_root: tmp,
      reserved_bytes: 0,
      archive_count: 1,
      entry_count: 2,
      extracted_bytes: 20,
      manifest: JSON.stringify({
        entries: [{ path: "movie.mkv", sizeBytes: 10 }, { path: "subs/movie.srt", sizeBytes: 5 }],
      }),
      error: "unpack_failed: OUTPUT_VERIFICATION_FAILED",
      created_at: now,
      updated_at: now,
      completed_at: null,
      released_at: null,
      ...over,
    } as never)
    .execute();
  return id;
}

const service = () => new UnpackReconciliationService(ctx.handle.db, roots);

describe("unpack reconciliation surfaces the whole truth", () => {
  it("shows the original payload, the operation and declared-vs-actual output", async () => {
    writeFileSync(path.join(staging(), "movie.mkv"), "0123456789");
    mkdirSync(path.join(staging(), "subs"), { recursive: true });
    writeFileSync(path.join(staging(), "subs", "movie.srt"), "01234");

    const id = await seedOperation();
    const recon = await service().byId(id);

    expect(recon).not.toBeNull();
    expect(recon!.sourcePath).toMatch(/release\.rar$/);
    expect(recon!.declaredEntryCount).toBe(2);
    expect(recon!.declaredEntries.map((e) => e.path)).toEqual(["movie.mkv", "subs/movie.srt"]);
    const states = Object.fromEntries(recon!.outputs.map((o) => [o.relativePath, o.state]));
    expect(states["movie.mkv"]).toBe("declared-present");
    expect(states["subs/movie.srt"]).toBe("declared-present");
    expect(recon!.stoppedBecause).toBeTruthy();
  });

  it("marks output the archive never declared as UNDECLARED and NON-SELECTABLE", async () => {
    writeFileSync(path.join(staging(), "movie.mkv"), "0123456789");
    // an extractor produced something nobody declared — the classic laundering vector
    writeFileSync(path.join(staging(), "surprise.exe"), "MZ-payload");

    const id = await seedOperation();
    const recon = await service().byId(id);

    const surprise = recon!.outputs.find((o) => o.relativePath === "surprise.exe")!;
    expect(surprise.state).toBe("undeclared");
    expect(surprise.selectable).toBe(false);
    expect(surprise.note).toMatch(/UNDECLARED/);

    // there is NO selectable undeclared output anywhere — no blind-trust path exists
    expect(recon!.outputs.filter((o) => o.state === "undeclared" && o.selectable)).toEqual([]);
  });

  it("reports declared entries that were never produced", async () => {
    writeFileSync(path.join(staging(), "movie.mkv"), "0123456789");
    const id = await seedOperation();
    const recon = await service().byId(id);

    const missing = recon!.outputs.find((o) => o.relativePath === "subs/movie.srt")!;
    expect(missing.state).toBe("declared-missing");
    expect(missing.selectable).toBe(false);
  });

  it("never follows or offers a link found in extractor output", async () => {
    writeFileSync(path.join(staging(), "movie.mkv"), "0123456789");
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-recon-outside-"));
    writeFileSync(path.join(outside, "secret"), "not-yours");
    try {
      symlinkSync(path.join(outside, "secret"), path.join(staging(), "link.mkv"));
    } catch {
      rmSync(outside, { recursive: true, force: true });
      return;
    }
    const id = await seedOperation();
    const recon = await service().byId(id);
    const link = recon!.outputs.find((o) => o.relativePath === "link.mkv")!;
    expect(link.selectable).toBe(false);
    expect(link.note).toMatch(/link/i);
    rmSync(outside, { recursive: true, force: true });
  });

  it("refuses to enumerate a staging path outside every registered root", async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), "mediarr-elsewhere-"));
    writeFileSync(path.join(elsewhere, "leak.mkv"), "x");
    const id = await seedOperation({ staging_path: elsewhere });
    const recon = await service().byId(id);
    // no host paths leak through an unregistered staging root
    expect(recon!.outputs.filter((o) => o.state !== "declared-missing")).toEqual([]);
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("lists operations awaiting reconciliation and records an operator rejection", async () => {
    const id = await seedOperation();
    expect((await service().list()).map((r) => r.operationId)).toContain(id);

    await service().reject(id, "release is junk");
    const after = await service().byId(id);
    expect(after!.status).toBe("failed");
    expect(after!.error).toMatch(/rejected by operator/);
  });
});

describe("failure classification separates a safety rejection from a broken environment", () => {
  it("classifies a safety-gate rejection as UNSAFE_ARCHIVE", () => {
    const c = classifyUnpackFailure("failed", "unpack_failed: UNSAFE_ARCHIVE traversal entry");
    expect(c.classification).toBe("UNSAFE_ARCHIVE");
    expect(c.stoppedBecause).toMatch(/safety gate/i);
  });

  it("classifies a missing extractor as an ENVIRONMENT problem, not an unsafe release", () => {
    const c = classifyUnpackFailure("failed", "unpack_failed: EXTRACTOR_UNAVAILABLE");
    expect(c.classification).toBe("ENVIRONMENT");
    expect(c.stoppedBecause).toMatch(/environment/i);
  });

  it("classifies a budget breach as unsafe", () => {
    expect(classifyUnpackFailure("failed", "ARCHIVE_BUDGET_EXCEEDED").classification).toBe(
      "UNSAFE_ARCHIVE"
    );
  });
});
