import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { UnpackOperationJournal } from "./unpack-journal.js";

for (const dialect of await testDialects()) {
  describe(`durable unpack reservation [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let root: string;
    let staging: string;

    beforeEach(async () => {
      ctx = await dialect.create();
      root = await fsp.mkdtemp(path.join(os.tmpdir(), "mediarr-unpack-journal-"));
      staging = path.join(root, "staging");
      await fsp.mkdir(staging, { recursive: true });
    });
    afterEach(async () => {
      await ctx.cleanup();
      await fsp.rm(root, { recursive: true, force: true });
    });

    async function grab(id: string, source: string): Promise<void> {
      await ctx.handle.db
        .insertInto("grabs")
        .values({
          id,
          release_title: `${id}.1080p.WEBDL-GRP`,
          resource_ref: "movie:test",
          indexer_id: null,
          download_client_id: null,
          external_client_job_id: null,
          status: "completed",
          grabbed_at: nowIso(),
          completed_at: nowIso(),
          import_plan_id: null,
          correlation_id: `corr-${id}`,
          stall_strikes: 0,
          last_progress: 1,
          last_progress_at: nowIso(),
          failure_reason: null,
          output_path: source,
          representation_slot: null,
          representation_slot_id: null,
          representation_slot_key: null,
          idempotency_key: `key-${id}`,
        })
        .execute();
    }

    it("persists reservation, monotonic progress, manifest and terminal release", async () => {
      const source = path.join(root, "release.zip");
      await fsp.writeFile(source, "archive");
      await grab("grab-1", source);
      const journal = await UnpackOperationJournal.begin(ctx.handle.db, {
        grabId: "grab-1",
        sourcePath: source,
        stagingRoot: staging,
        dialect: dialect.name,
        minFreeBytes: 0,
        freeBytesFn: async () => 1_000,
      });
      const output = path.join(staging, "operation", "archive-000");
      await fsp.mkdir(output, { recursive: true });
      await journal.reserve(500, output);
      await journal.progress(3, 200);
      await journal.progress(2, 100); // stale progress cannot move backwards
      await journal.staged({
        stagingPath: path.dirname(output),
        archiveCount: 1,
        entryCount: 3,
        extractedBytes: 500,
        manifest: { files: ["movie.mkv"] },
      });
      await journal.release("imported");

      const row = await ctx.handle.db
        .selectFrom("unpack_operations")
        .selectAll()
        .where("grab_id", "=", "grab-1")
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("imported");
      expect(Number(row.reserved_bytes)).toBe(500);
      expect(row.entry_count).toBe(3);
      expect(Number(row.extracted_bytes)).toBe(500);
      expect(row.released_at).not.toBeNull();
      expect(JSON.parse(row.manifest!)).toEqual({ files: ["movie.mkv"] });
    });

    it("accounts concurrent outstanding reservations on the same filesystem", async () => {
      const sourceA = path.join(root, "a.zip");
      const sourceB = path.join(root, "b.zip");
      await fsp.writeFile(sourceA, "a");
      await fsp.writeFile(sourceB, "b");
      await grab("grab-a", sourceA);
      await grab("grab-b", sourceB);
      const begin = (grabId: string, sourcePath: string) =>
        UnpackOperationJournal.begin(ctx.handle.db, {
          grabId,
          sourcePath,
          stagingRoot: staging,
          dialect: dialect.name,
          minFreeBytes: 0,
          freeBytesFn: async () => 150,
        });
      const first = await begin("grab-a", sourceA);
      const second = await begin("grab-b", sourceB);
      const outA = path.join(staging, "a", "archive-000");
      const outB = path.join(staging, "b", "archive-000");
      await fsp.mkdir(outA, { recursive: true });
      await fsp.mkdir(outB, { recursive: true });
      await first.reserve(100, outA);
      await expect(second.reserve(60, outB)).rejects.toMatchObject({
        code: "INSUFFICIENT_STAGING_SPACE",
      });
      await first.progress(1, 80);
      await expect(second.reserve(60, outB)).resolves.toBeUndefined();
    });

    it("fails closed on a live prior owner or changed source identity", async () => {
      const source = path.join(root, "owned.zip");
      await fsp.writeFile(source, "first");
      await grab("grab-owned", source);
      const input = {
        grabId: "grab-owned",
        sourcePath: source,
        stagingRoot: staging,
        dialect: dialect.name,
        minFreeBytes: 0,
      } as const;
      const journal = await UnpackOperationJournal.begin(ctx.handle.db, input);
      await expect(UnpackOperationJournal.begin(ctx.handle.db, input)).rejects.toMatchObject({
        code: "EXTRACTION_FAILED",
      });
      await journal.failed("test reset");
      await journal.release("failed");
      await fsp.writeFile(source, "changed-size-and-identity");
      await expect(UnpackOperationJournal.begin(ctx.handle.db, input)).rejects.toMatchObject({
        code: "EXTRACTION_FAILED",
      });
      const row = await ctx.handle.db
        .selectFrom("unpack_operations")
        .select(["status", "released_at"])
        .where("grab_id", "=", "grab-owned")
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("needs_review");
      expect(row.released_at).not.toBeNull();
    });
  });
}
