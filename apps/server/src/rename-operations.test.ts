import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { isWithin, statIdentity, OwnershipGraph } from "@mediarr/storage";
import { EffectBroker } from "./effects/broker.js";
import { MutationGuard, RuntimeModeService } from "./services/operations.js";
import type { Runtime } from "./services/runtime.js";
import { RenameOperationsService } from "./services/renameOperations.js";
import { RenamePreviewService } from "./services/renamePreview.js";
import { MovieFileAssignmentsService } from "./services/movieFileAssignments.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    if (
      !isWithin(tmpdir(), directory) ||
      !path.basename(directory).startsWith("mediarr-rename-ops-")
    )
      throw new Error("Unsafe fixture cleanup");
    rmSync(directory, { recursive: true, force: true });
  }
});

async function fixture(db: Db) {
  const root = mkdtempSync(path.join(tmpdir(), "mediarr-rename-ops-"));
  directories.push(root);
  const movie = path.join(root, "movies");
  const series = path.join(root, "series");
  mkdirSync(movie);
  mkdirSync(series);
  const source = path.join(movie, "before.mkv");
  writeFileSync(source, "synthetic rename bytes");
  const identity = await statIdentity(source);
  const repository = new MovieRepository(db);
  const movieId = await repository.create({ title: "Renamed", year: 2026 });
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .executeTakeFirstOrThrow();
  const id = randomUUID();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: source,
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
      media_info: null,
      discovered_at: nowIso(),
      verified_at: nowIso(),
      missing_since: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      quick_hash: null,
      import_quality: "Bluray-1080p",
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  await repository.attachFile(edition.id, id);
  await db
    .insertInto("app_settings")
    .values({
      key: "naming.movieFile",
      value: "{MovieTitle} ({Year}) - {Quality}",
      updated_at: nowIso(),
    })
    .execute();
  await new OwnershipGraph(db).ingestLibraryFile(id, source);
  let denied = false;
  let failMetadata = false;
  const broker = (database: Db) =>
    new EffectBroker(new MutationGuard(new RuntimeModeService(database), async () => denied));
  const runtime = {
    libraryRoots: { movie, series },
    workbench: {
      roots: () => [
        { id: "movies", path: movie, kind: "library", domain: "movie", writable: true },
        { id: "series", path: series, kind: "library", domain: "series", writable: true },
      ],
    },
    effectBroker: broker(db),
    authorizeDatabaseMutation: async (transaction: Db, op: string) => {
      if (failMetadata && !existsSync(source)) throw new Error("synthetic metadata outage");
      const grant = await broker(transaction).authorize("DB_MUTATE", op);
      return grant.granted ? grant.capability : null;
    },
  } as Pick<Runtime, "libraryRoots" | "workbench" | "effectBroker" | "authorizeDatabaseMutation">;
  return {
    root,
    movie,
    source,
    id,
    movieId,
    identity,
    runtime,
    service: new RenameOperationsService(db, runtime),
    resourceRef: `movie:${movieId}`,
    deny: () => {
      denied = true;
    },
    allow: () => {
      denied = false;
    },
    failMetadata: (value: boolean) => {
      failMetadata = value;
    },
  };
}

async function recordImportReceipt(
  db: Db,
  input: {
    sourcePath: string;
    deviceId: string;
    inode: string;
    sizeBytes: number;
  }
) {
  const planId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "completed",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: now,
      error: null,
      op_count: 1,
    })
    .execute();
  await db
    .insertInto("file_operations")
    .values({
      id: randomUUID(),
      plan_id: planId,
      step_index: 0,
      kind: "place",
      source_path: null,
      target_path: input.sourcePath,
      expected: JSON.stringify({
        targetReceipt: {
          type: "file",
          deviceId: input.deviceId,
          inode: input.inode,
          sizeBytes: input.sizeBytes,
          sha256: "a".repeat(64),
        },
      }),
      state: "done",
      attempt: 1,
      started_at: now,
      finished_at: now,
      error: null,
    })
    .execute();
  await db
    .insertInto("grabs")
    .values({
      id: randomUUID(),
      release_title: "Proof.Movie.2026.1080p.BluRay-OldGroup",
      resource_ref: null,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "imported",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: planId,
      correlation_id: randomUUID(),
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: input.sourcePath,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: null,
    })
    .execute();
}

async function recordLiveRenameJob(db: Db, planId: string, resourceRef: string) {
  const now = nowIso();
  await db
    .insertInto("jobs")
    .values({
      id: randomUUID(),
      type: "library.rename-resume",
      status: "running",
      priority: 0,
      resource_ref: resourceRef,
      payload: JSON.stringify({ planId }),
      idempotency_key: null,
      attempt: 1,
      max_attempts: 1,
      backoff_base_ms: 1000,
      run_at: now,
      timeout_ms: null,
      queued_at: now,
      started_at: now,
      finished_at: null,
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      heartbeat_at: now,
      worker_id: "rename-test-worker",
      cancel_requested: 0,
      parent_job_id: null,
      progress_current: null,
      progress_total: null,
      progress_unit: null,
      phase: "executing",
      result: null,
      error: null,
      correlation_id: planId,
      workload: "import",
      waiting_reason: null,
      execution_generation: 1,
    })
    .execute();
}

for (const dialect of await testDialects())
  describe(`rename operations (${dialect.name})`, () => {
    it("admits either a concurrent assignment correction or rename plan, never both", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const assignments = new MovieFileAssignmentsService(db, async () => true);
        const assignmentReview = await assignments.detail(f.movieId, f.id);
        const renameReview = await f.service.evidence.review(f.resourceRef, f.id);
        const [assignment, rename] = await Promise.allSettled([
          assignments.replace({
            movieId: f.movieId,
            fileAssetId: f.id,
            revision: assignmentReview.revision,
            targetIds: [],
            actorId: "fixture-admin",
            correlationId: "concurrent-assignment-rename",
          }),
          f.service.prepare(f.resourceRef, f.id, renameReview.token, null),
        ]);
        expect([assignment, rename].filter((result) => result.status === "fulfilled")).toHaveLength(
          1
        );
        const plans = await db.selectFrom("rename_operations").selectAll().execute();
        const bindings = await db
          .selectFrom("movie_edition_files")
          .selectAll()
          .where("file_asset_id", "=", f.id)
          .execute();
        expect(plans).toHaveLength(rename.status === "fulfilled" ? 1 : 0);
        expect(bindings).toHaveLength(assignment.status === "fulfilled" ? 0 : 1);
        expect(await db.selectFrom("import_plans").selectAll().execute()).toHaveLength(
          plans.length
        );
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses binding drift between review and transactional rename admission", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const originalReview = f.service.evidence.review.bind(f.service.evidence);
        f.service.evidence.review = async (...args) => {
          const evidence = await originalReview(...args);
          await ctx.handle.db
            .deleteFrom("movie_edition_files")
            .where("file_asset_id", "=", f.id)
            .execute();
          return evidence;
        };
        await expect(f.service.prepare(f.resourceRef, f.id, review.token, null)).rejects.toThrow();
        expect(await ctx.handle.db.selectFrom("rename_operations").selectAll().execute()).toEqual(
          []
        );
        expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
      } finally {
        await ctx.cleanup();
      }
    });

    it("moves media and companion, preserves FileAsset/mappings, and retries idempotently", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const sidecar = f.source.replace(/\.mkv$/, ".en.srt");
        writeFileSync(sidecar, "1\n00:00:00,000 --> 00:00:01,000\nProof\n");
        const artifactId = randomUUID();
        await ctx.handle.db
          .insertInto("subtitle_artifacts")
          .values({
            id: artifactId,
            media_file_asset_id: f.id,
            language: "en",
            forced: 0,
            hearing_impaired: 0,
            kind: "external",
            origin: "original",
            parent_artifact_id: null,
            path: sidecar,
            stream_index: null,
            provider: null,
            score: null,
            format: "srt",
            superseded_at: null,
            created_at: nowIso(),
          })
          .execute();
        const reviewed = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, reviewed.token, null);
        const outcome = await f.service.execute(planId);
        expect(
          outcome,
          (await f.service.list(f.resourceRef)).operations[0]?.error?.slice(-1200)
        ).toEqual({ planId, status: "completed" });
        expect(existsSync(f.source)).toBe(false);
        expect(readFileSync(reviewed.files[0]!.targetPath, "utf8")).toBe("synthetic rename bytes");
        const file = await ctx.handle.db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", f.id)
          .executeTakeFirstOrThrow();
        expect(file.path).toBe(reviewed.files[0]!.targetPath);
        expect(
          await ctx.handle.db
            .selectFrom("movie_edition_files")
            .selectAll()
            .where("file_asset_id", "=", f.id)
            .execute()
        ).toHaveLength(1);
        expect(
          (
            await ctx.handle.db
              .selectFrom("subtitle_artifacts")
              .select("path")
              .where("id", "=", artifactId)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(reviewed.files[1]!.targetPath);
        expect(await f.service.prepare(f.resourceRef, f.id, reviewed.token, null)).toBe(planId);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "completed" });
        expect(
          await ctx.handle.db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "library.renamed")
            .execute()
        ).toHaveLength(1);
      } finally {
        await ctx.cleanup();
      }
    });

    it("recovers a completed move after a metadata outage without moving again", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        f.failMetadata(true);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "metadata_pending" });
        expect(existsSync(f.source)).toBe(false);
        expect(
          (
            await ctx.handle.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.id)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(f.source);
        f.failMetadata(false);
        const restarted = new RenameOperationsService(ctx.handle.db, f.runtime, {
          beforeMoveRename: async () => {
            throw new Error("Recovery must never move bytes");
          },
        });
        expect(await restarted.recover(planId)).toEqual({ planId, status: "completed" });
      } finally {
        await ctx.cleanup();
      }
    });

    it("recovers after later movie and naming edits without overwriting them", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        f.failMetadata(true);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "metadata_pending" });
        expect(existsSync(f.source)).toBe(false);

        const editedTitle = "Catalog edit during rename recovery";
        const editedAt = "2026-10-09T12:34:56.000Z";
        const editedTemplate = "{MovieTitle} - edited after review";
        await ctx.handle.db
          .updateTable("movies")
          .set({ title: editedTitle, updated_at: editedAt })
          .where("identity_id", "=", f.movieId)
          .execute();
        await ctx.handle.db
          .updateTable("app_settings")
          .set({ value: editedTemplate, updated_at: editedAt })
          .where("key", "=", "naming.movieFile")
          .execute();

        f.failMetadata(false);
        expect(await f.service.recover(planId)).toEqual({ planId, status: "completed" });
        const movie = await ctx.handle.db
          .selectFrom("movies")
          .select(["title", "updated_at"])
          .where("identity_id", "=", f.movieId)
          .executeTakeFirstOrThrow();
        expect(movie).toEqual({ title: editedTitle, updated_at: editedAt });
        expect(
          (
            await ctx.handle.db
              .selectFrom("app_settings")
              .select("value")
              .where("key", "=", "naming.movieFile")
              .executeTakeFirstOrThrow()
          ).value
        ).toBe(editedTemplate);
        expect(
          (
            await ctx.handle.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.id)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(review.files[0]!.targetPath);
      } finally {
        await ctx.cleanup();
      }
    });

    it("denies Observe before journaling and denies queued execution after mode drift", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        f.deny();
        await expect(f.service.prepare(f.resourceRef, f.id, review.token, null)).rejects.toThrow();
        expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
        f.allow();
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        f.deny();
        await expect(f.service.execute(planId)).rejects.toThrow();
        expect(existsSync(f.source)).toBe(true);
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("requires an active job lease before claiming and again at the native move boundary", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const aborted = new AbortController();
        aborted.abort(new Error("job lease expired"));
        await expect(
          f.service.execute(planId, false, {
            signal: aborted.signal,
            assertActive: async () => {
              throw new Error("job lease expired");
            },
          })
        ).rejects.toThrow("job lease expired");
        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe("planned");
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);

        let active = true;
        const guarded = new RenameOperationsService(ctx.handle.db, f.runtime, {
          beforeMoveRename: async () => {
            active = false;
          },
        });
        expect(
          await guarded.execute(planId, false, {
            signal: new AbortController().signal,
            assertActive: async () => {
              if (!active) throw new Error("job lease expired");
            },
          })
        ).toEqual({ planId, status: "needs_review" });
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("preserves both files at a late occupied target and will not cancel it blindly", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const service = new RenameOperationsService(ctx.handle.db, f.runtime, {
          beforeMoveRename: async (_source, target) => {
            writeFileSync(target, "unrelated target");
          },
        });
        expect((await service.execute(planId)).status).toBe("needs_review");
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
        expect(readFileSync(review.files[0]!.targetPath, "utf8")).toBe("unrelated target");
        await expect(service.cancel(planId)).rejects.toThrow();
      } finally {
        await ctx.cleanup();
      }
    });

    it("rejects a target-parent junction replacement before moving the source", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const originalParent = path.join(f.root, "original-target-parent");
        const redirectedParent = path.join(f.root, "redirected-movies");
        mkdirSync(redirectedParent);
        const targetParent = path.dirname(review.files[0]!.targetPath);
        expect(isWithin(f.root, targetParent)).toBe(true);
        expect(isWithin(f.root, originalParent)).toBe(true);
        expect(isWithin(f.root, redirectedParent)).toBe(true);

        const service = new RenameOperationsService(ctx.handle.db, f.runtime, {
          beforeMoveRename: async () => {
            renameSync(targetParent, originalParent);
            symlinkSync(
              redirectedParent,
              targetParent,
              process.platform === "win32" ? "junction" : "dir"
            );
          },
        });

        expect((await service.execute(planId)).status).toBe("needs_review");
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
        expect(
          existsSync(path.join(redirectedParent, path.basename(review.files[0]!.targetPath)))
        ).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses execution when a new companion appears after review", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        expect(review.files).toHaveLength(1);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const companion = f.source.replace(/\.mkv$/, ".en.srt");
        writeFileSync(companion, "New subtitle after review");

        expect((await f.service.execute(planId)).status).toBe("needs_review");
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
        expect(readFileSync(companion, "utf8")).toBe("New subtitle after review");
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("rejects late ownership drift before movement and preserves both source aliases", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const service = new RenameOperationsService(ctx.handle.db, f.runtime, {
          beforeMoveRename: async (source) => {
            linkSync(source, path.join(f.root, "other-owner.mkv"));
          },
        });
        expect((await service.execute(planId)).status).toBe("needs_review");
        expect(readFileSync(path.join(f.root, "other-owner.mkv"), "utf8")).toBe(
          "synthetic rename bytes"
        );
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
        expect(readFileSync(f.source, "utf8")).toBe("synthetic rename bytes");
        expect(
          (
            await ctx.handle.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.id)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(f.source);
        await expect(service.recover(planId)).rejects.toThrow();
      } finally {
        await ctx.cleanup();
      }
    });

    it("cancels an untouched plan and permanently prevents its queued execution", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        expect(await f.service.cancel(planId)).toEqual({ planId, status: "cancelled" });
        expect((await f.service.execute(planId)).status).toBe("cancelled");
        expect(existsSync(f.source)).toBe(true);
        const next = await f.service.evidence.review(f.resourceRef, f.id);
        expect(next.token).not.toBe(review.token);
        expect(await f.service.prepare(f.resourceRef, f.id, next.token, null)).not.toBe(planId);
      } finally {
        await ctx.cleanup();
      }
    });
    it("rejects a stale naming review without creating a journal", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        await ctx.handle.db
          .updateTable("app_settings")
          .set({ value: "{MovieTitle} - new" })
          .where("key", "=", "naming.movieFile")
          .execute();
        await expect(f.service.prepare(f.resourceRef, f.id, review.token, null)).rejects.toThrow(
          "changed"
        );
        expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(
          0
        );
        expect(existsSync(f.source)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("permits only one outstanding reviewed plan per FileAsset", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        await f.service.prepare(f.resourceRef, f.id, review.token, null);
        await ctx.handle.db
          .updateTable("app_settings")
          .set({ value: "{MovieTitle} - new" })
          .where("key", "=", "naming.movieFile")
          .execute();
        const next = await f.service.evidence.review(f.resourceRef, f.id);
        await expect(f.service.prepare(f.resourceRef, f.id, next.token, null)).rejects.toThrow(
          "Another rename"
        );
        expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(
          1
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("leaves metadata unchanged when a completed target is replaced before recovery", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        f.failMetadata(true);
        expect((await f.service.execute(planId)).status).toBe("metadata_pending");
        f.failMetadata(false);
        writeFileSync(review.files[0]!.targetPath, "replacement bytes");
        await expect(f.service.recover(planId)).rejects.toThrow("receipt");
        expect(
          (
            await ctx.handle.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.id)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(f.source);
      } finally {
        await ctx.cleanup();
      }
    });

    it("requires explicit resume after a placement crash and completes the remaining companion exactly once", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const companion = f.source.replace(/\.mkv$/, ".en.srt");
        writeFileSync(companion, "Synthetic subtitle");
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const crashed = new RenameOperationsService(ctx.handle.db, f.runtime, {
          failpoint: { stepIndex: 1, when: "after-execute" },
        });
        expect((await crashed.execute(planId)).status).toBe("needs_review");
        expect(readFileSync(review.files[0]!.targetPath, "utf8")).toBe("synthetic rename bytes");
        await expect(f.service.recover(planId)).rejects.toThrow("incomplete");
        await expect(f.service.cancel(planId)).rejects.toThrow();
        expect(
          (
            await ctx.handle.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.id)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(f.source);
        expect(existsSync(companion)).toBe(true);
        expect(await f.service.execute(planId, true)).toEqual({ planId, status: "completed" });
        expect(existsSync(companion)).toBe(false);
        expect(readFileSync(review.files[1]!.targetPath, "utf8")).toBe("Synthetic subtitle");
        expect(await f.service.execute(planId, true)).toEqual({ planId, status: "completed" });
      } finally {
        await ctx.cleanup();
      }
    });

    it("explicitly resumes a reviewed placement after the native rename completed without a journal receipt", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const companion = f.source.replace(/\.mkv$/, ".en.srt");
        writeFileSync(companion, "Synthetic subtitle");
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const interrupted = new RenameOperationsService(ctx.handle.db, f.runtime, {
          beforeMoveRename: async (source, target) => {
            // Model a native rename that succeeded just as the worker lost its completion report.
            renameSync(source, target);
            throw new Error("simulated native completion loss after placement");
          },
        });

        expect(await interrupted.execute(planId)).toEqual({ planId, status: "needs_review" });
        expect(existsSync(f.source)).toBe(false);
        expect(readFileSync(review.files[0]!.targetPath, "utf8")).toBe("synthetic rename bytes");
        const placement = await ctx.handle.db
          .selectFrom("file_operations")
          .select(["state", "attempt"])
          .where("plan_id", "=", planId)
          .where("kind", "=", "place")
          .where("source_path", "=", f.source)
          .executeTakeFirstOrThrow();
        expect(placement.state).toBe("needs_review");
        expect(placement.attempt).toBeGreaterThanOrEqual(1);
        expect(existsSync(companion)).toBe(true);

        expect(await f.service.execute(planId, true)).toEqual({ planId, status: "completed" });
        expect(existsSync(f.source)).toBe(false);
        expect(existsSync(companion)).toBe(false);
        expect(readFileSync(review.files[0]!.targetPath, "utf8")).toBe("synthetic rename bytes");
        expect(readFileSync(review.files[1]!.targetPath, "utf8")).toBe("Synthetic subtitle");
        const companionPlacement = await ctx.handle.db
          .selectFrom("file_operations")
          .select(["state", "attempt"])
          .where("plan_id", "=", planId)
          .where("kind", "=", "place")
          .where("source_path", "=", companion)
          .executeTakeFirstOrThrow();
        expect(companionPlacement).toEqual({ state: "done", attempt: 1 });
        expect(await f.service.execute(planId, true)).toEqual({ planId, status: "completed" });
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses explicit resume when an already-moved target no longer matches its receipt", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const companion = f.source.replace(/\.mkv$/, ".en.srt");
        writeFileSync(companion, "Synthetic subtitle");
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const crashed = new RenameOperationsService(ctx.handle.db, f.runtime, {
          failpoint: { stepIndex: 1, when: "after-execute" },
        });
        expect((await crashed.execute(planId)).status).toBe("needs_review");
        const mediaTarget = review.files[0]!.targetPath;
        expect(existsSync(mediaTarget)).toBe(true);
        await ctx.handle.db
          .updateTable("file_operations")
          .set({ state: "needs_review" })
          .where("plan_id", "=", planId)
          .where("kind", "=", "place")
          .where("source_path", "=", f.source)
          .execute();
        writeFileSync(mediaTarget, "corrupted rename bytes");

        expect((await f.service.execute(planId, true)).status).toBe("needs_review");
        expect(readFileSync(mediaTarget, "utf8")).toBe("corrupted rename bytes");
        expect(existsSync(f.source)).toBe(false);
        expect(readFileSync(companion, "utf8")).toBe("Synthetic subtitle");
        expect(
          (
            await ctx.handle.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.id)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(f.source);
      } finally {
        await ctx.cleanup();
      }
    });

    it("marks an interrupted execution for review when no live rename job owns it", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        await ctx.handle.db
          .updateTable("rename_operations")
          .set({ status: "executing" })
          .where("plan_id", "=", planId)
          .execute();

        await f.service.recoverInterrupted();

        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe("needs_review");
        expect(existsSync(f.source)).toBe(true);
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("keeps a live rename lease, then reconciles it after expiry for explicit resume", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        await ctx.handle.db
          .updateTable("rename_operations")
          .set({ status: "executing" })
          .where("plan_id", "=", planId)
          .execute();
        await recordLiveRenameJob(ctx.handle.db, planId, f.resourceRef);

        await f.service.recoverInterrupted();

        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe("executing");
        expect(existsSync(f.source)).toBe(true);
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);

        await ctx.handle.db
          .updateTable("jobs")
          .set({ lease_expires_at: new Date(Date.now() - 1_000).toISOString() })
          .where("correlation_id", "=", planId)
          .execute();
        await f.service.reconcileLeases();

        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe("needs_review");
        expect(await f.service.execute(planId, true)).toEqual({ planId, status: "completed" });
        expect(existsSync(f.source)).toBe(false);
        expect(existsSync(review.files[0]!.targetPath)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("does not let another same-resource rename lease hold this plan", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        await ctx.handle.db
          .updateTable("rename_operations")
          .set({ status: "executing" })
          .where("plan_id", "=", planId)
          .execute();
        await recordLiveRenameJob(ctx.handle.db, randomUUID(), f.resourceRef);

        await f.service.recoverInterrupted();

        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe("needs_review");
        expect(await f.service.execute(planId, true)).toEqual({ planId, status: "completed" });
        expect(existsSync(f.source)).toBe(false);
        expect(existsSync(review.files[0]!.targetPath)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("defers completed-journal reconciliation for its live lease, then recovers metadata", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        f.failMetadata(true);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "metadata_pending" });
        expect(existsSync(f.source)).toBe(false);
        f.failMetadata(false);
        await ctx.handle.db
          .updateTable("rename_operations")
          .set({ status: "executing" })
          .where("plan_id", "=", planId)
          .execute();
        await recordLiveRenameJob(ctx.handle.db, planId, f.resourceRef);

        await f.service.reconcileLeases();
        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe("executing");

        await ctx.handle.db
          .updateTable("jobs")
          .set({ lease_expires_at: new Date(Date.now() - 1_000).toISOString() })
          .where("correlation_id", "=", planId)
          .execute();
        await f.service.reconcileLeases();
        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe(
          "metadata_pending"
        );
        expect(await f.service.recover(planId)).toEqual({ planId, status: "completed" });
        expect(
          (
            await ctx.handle.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.id)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(review.files[0]!.targetPath);
      } finally {
        await ctx.cleanup();
      }
    });

    it("preserves release-group provenance through a completed rename", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        await recordImportReceipt(ctx.handle.db, {
          sourcePath: f.source,
          deviceId: f.identity.deviceId,
          inode: f.identity.inode,
          sizeBytes: f.identity.sizeBytes,
        });
        await ctx.handle.db
          .updateTable("app_settings")
          .set({ value: "{MovieTitle} - {ReleaseGroup}" })
          .where("key", "=", "naming.movieFile")
          .execute();
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        expect(review.files[0]!.targetPath).toContain("OldGroup");
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "completed" });

        const preview = await new RenamePreviewService(ctx.handle.db, f.runtime as Runtime).preview(
          f.resourceRef
        );
        expect(preview?.rows[0]?.releaseGroup).toBe("OldGroup");
        expect(preview?.rows[0]?.proposedPath).toContain("OldGroup");
      } finally {
        await ctx.cleanup();
      }
    });

    it("cannot downgrade a completion won by concurrent metadata recovery", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.id);
        const planId = await f.service.prepare(f.resourceRef, f.id, review.token, null);
        const racing = new RenameOperationsService(ctx.handle.db, f.runtime, {
          afterJournal: async () => {
            await f.service.recover(planId);
          },
        });
        expect(await racing.execute(planId)).toEqual({ planId, status: "completed" });
        expect((await f.service.list(f.resourceRef)).operations[0]?.status).toBe("completed");
        expect(
          await ctx.handle.db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "library.renamed")
            .execute()
        ).toHaveLength(1);
      } finally {
        await ctx.cleanup();
      }
    });

    it("renames a multi-episode file once and preserves both canonical episode links", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        await db.deleteFrom("movie_edition_files").where("file_asset_id", "=", f.id).execute();
        const series = new SeriesRepository(db);
        const seriesId = await series.create({ title: "Proof Series", year: 2026 });
        await series.addSeason(seriesId, 1);
        const first = await series.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 1,
          title: "One",
        });
        const second = await series.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 2,
          title: "Two",
        });
        await series.mapFileToEpisodes(f.id, [first, second]);
        f.runtime.libraryRoots.series = f.runtime.libraryRoots.movie;
        const ref = `series:${seriesId}`;
        const review = await f.service.evidence.review(ref, f.id);
        expect(review.files[0]!.targetPath).toContain("S01E01-E02");
        const planId = await f.service.prepare(ref, f.id, review.token, null);
        expect((await f.service.execute(planId)).status).toBe("completed");
        expect(
          await db
            .selectFrom("episode_file_mappings")
            .selectAll()
            .where("file_asset_id", "=", f.id)
            .execute()
        ).toHaveLength(2);
        expect(
          (await new RenamePreviewService(db, f.runtime as Runtime).preview(ref))?.rows[0]?.status
        ).toBe("unchanged");
      } finally {
        await ctx.cleanup();
      }
    });
  });
