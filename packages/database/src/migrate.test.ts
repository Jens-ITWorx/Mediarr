import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import {
  down as rollbackWorkbenchDigestMigration,
  invalidateLegacyWorkbenchPlans,
} from "./migrations/0053_workbench_source_content_digest.js";
import { testDialects } from "./testing.js";
import { up as addVolume, down as dropVolume } from "./migrations/0325_comic_reading_list_volume.js";

/**
 * Repository/migration contract tests — identical assertions on every configured dialect.
 * SQLite always runs; PostgreSQL runs when TEST_POSTGRES_URL is set (CI matrix).
 */
const dialects = await testDialects();

describe.each(dialects)("database contract [$name]", ({ create }) => {
  it("preserves existing reading-list entries and refuses to discard volume constraints", async () => {
    const { handle, cleanup } = await create();
    const db = handle.db;
    const schema = db as unknown as Parameters<typeof addVolume>[0];
    try {
      await dropVolume(schema);
      const id = randomUUID();
      await db.insertInto("comic_reading_lists").values({
        id, name: "Test", description: null, source: "cbl", created_at: nowIso(), updated_at: nowIso(),
      }).execute();
      const item = { list_id: id, position: 0, series_title: "物語", issue_identifier: "01", issue_identity_id: null };
      await db.insertInto("comic_reading_list_items").values(item).execute();
      await addVolume(schema);
      const read = () => db.selectFrom("comic_reading_list_items").selectAll().where("list_id", "=", id).executeTakeFirstOrThrow();
      expect(await read()).toMatchObject({ ...item, cbl_volume_year: null });
      await db.updateTable("comic_reading_list_items").set({ cbl_volume_year: 2020 }).where("list_id", "=", id).execute();
      await expect(dropVolume(schema)).rejects.toThrow("Cannot discard CBL volume identity");
      expect(await read()).toMatchObject({ ...item, cbl_volume_year: 2020 });
    } finally {
      await cleanup();
    }
  });

  it("migrates to latest idempotently", async () => {
    const { handle, cleanup } = await create();
    try {
      const { migrateToLatest } = await import("./migrate.js");
      await migrateToLatest(handle.db); // second run must be a no-op, not an error
    } finally {
      await cleanup();
    }
  });

  it("invalidates a non-terminal legacy Workbench plan whose source digest is absent", async () => {
    const { handle, cleanup } = await create();
    try {
      const now = nowIso();
      const planId = randomUUID();
      await handle.db
        .insertInto("workbench_plans")
        .values({
          id: planId,
          plan_hash: "legacy-plan-hash",
          status: "reviewed",
          origin: "manual",
          origin_ref: null,
          operation_count: 1,
          total_storage_delta_bytes: 0,
          safe_mode_at_review: 0,
          conflicts: null,
          created_by: null,
          created_at: now,
          updated_at: now,
          executed_at: null,
          job_id: null,
        })
        .execute();
      await handle.db
        .insertInto("workbench_plan_items")
        .values({
          id: randomUUID(),
          plan_id: planId,
          position: 0,
          source_path: "/downloads/legacy.mkv",
          source_device_id: "1",
          source_inode: "2",
          source_type: "file",
          source_size_bytes: 11,
          source_content_sha256: null,
          target_path: "/library/legacy.mkv",
          target_device_id: "1",
          target_root: "/library",
          domain: "movie",
          strategy: "hardlink",
          preserve_source: 1,
          ownership_expectation: "unknown:0",
          identity_revision: null,
          representation_target: "movie:hd",
          episode_targets: null,
          storage_delta_bytes: 0,
          ops: "[]",
          warnings: null,
          status: "pending",
          result_reason: null,
          import_plan_id: null,
        })
        .execute();

      await invalidateLegacyWorkbenchPlans(handle.db);

      const row = await handle.db
        .selectFrom("workbench_plans")
        .select(["status", "conflicts"])
        .where("id", "=", planId)
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("stale");
      expect(row.conflicts).toContain("PLAN_STALE");
      expect(row.conflicts).toContain("source-content digest");
    } finally {
      await cleanup();
    }
  });

  it("stales newly reviewed Workbench plans before a digest-schema rollback", async () => {
    const { handle, cleanup } = await create();
    try {
      const now = nowIso();
      const planId = randomUUID();
      await handle.db
        .insertInto("workbench_plans")
        .values({
          id: planId,
          plan_hash: "content-bound-plan-hash",
          status: "reviewed",
          origin: "manual",
          origin_ref: null,
          operation_count: 1,
          total_storage_delta_bytes: 0,
          safe_mode_at_review: 0,
          conflicts: null,
          created_by: null,
          created_at: now,
          updated_at: now,
          executed_at: null,
          job_id: null,
        })
        .execute();
      await handle.db
        .insertInto("workbench_plan_items")
        .values({
          id: randomUUID(),
          plan_id: planId,
          position: 0,
          source_path: "/downloads/reviewed.mkv",
          source_device_id: "1",
          source_inode: "2",
          source_type: "file",
          source_size_bytes: 11,
          source_content_sha256: "a".repeat(64),
          target_path: "/library/reviewed.mkv",
          target_device_id: "1",
          target_root: "/library",
          domain: "movie",
          strategy: "hardlink",
          preserve_source: 1,
          ownership_expectation: "unknown:0",
          identity_revision: null,
          representation_target: "movie:hd",
          episode_targets: null,
          storage_delta_bytes: 0,
          ops: "[]",
          warnings: null,
          status: "pending",
          result_reason: null,
          import_plan_id: null,
        })
        .execute();

      await rollbackWorkbenchDigestMigration(handle.db);

      const row = await handle.db
        .selectFrom("workbench_plans")
        .select(["status", "conflicts"])
        .where("id", "=", planId)
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("stale");
      expect(row.conflicts).toContain("schema rollback removed");
    } finally {
      await cleanup();
    }
  });

  it("round-trips a user and enforces username uniqueness", async () => {
    const { handle, cleanup } = await create();
    try {
      const now = nowIso();
      const user = {
        id: randomUUID(),
        username: "admin",
        password_hash: "x",
        role: "admin" as const,
        created_at: now,
        updated_at: now,
        disabled_at: null,
      };
      await handle.db.insertInto("users").values(user).execute();
      const loaded = await handle.db
        .selectFrom("users")
        .selectAll()
        .where("username", "=", "admin")
        .executeTakeFirstOrThrow();
      expect(loaded.id).toBe(user.id);
      expect(loaded.role).toBe("admin");

      await expect(
        handle.db
          .insertInto("users")
          .values({ ...user, id: randomUUID() })
          .execute()
      ).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });

  it("cascades session deletion when the user is deleted", async () => {
    const { handle, cleanup } = await create();
    try {
      const now = nowIso();
      const userId = randomUUID();
      await handle.db
        .insertInto("users")
        .values({
          id: userId,
          username: "temp",
          password_hash: "x",
          role: "user",
          created_at: now,
          updated_at: now,
          disabled_at: null,
        })
        .execute();
      await handle.db
        .insertInto("sessions")
        .values({
          token_hash: "h".repeat(64),
          user_id: userId,
          created_at: now,
          expires_at: now,
          last_seen_at: now,
          mfa_verified_at: null,
          ip: null,
          user_agent: null,
        })
        .execute();
      await handle.db.deleteFrom("users").where("id", "=", userId).execute();
      const sessions = await handle.db.selectFrom("sessions").selectAll().execute();
      expect(sessions).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });
});
