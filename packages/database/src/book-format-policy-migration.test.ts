import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "./index.js";
import { down, up } from "./migrations/0083_book_format_quality_profile.js";
import { testDialects } from "./testing.js";

const legacyTargetColumns = [
  "id",
  "work_identity_id",
  "edition_id",
  "format",
  "requirement",
  "monitored",
  "state",
  "fulfilled_asset_id",
  "last_evaluated_at",
  "created_at",
  "updated_at",
] as const;

async function addQualityProfile(db: Db, id: string, now: string) {
  await db
    .insertInto("quality_profiles")
    .values({
      id,
      name: `Synthetic ${id}`,
      items: JSON.stringify(["WEBDL-1080p"]),
      quality_groups: null,
      cutoff: "WEBDL-1080p",
      upgrades_allowed: 1,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: "{}",
      size_limits: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
}

describe.each(await testDialects())("Book format policy migration [$name]", ({ create }) => {
  it("preserves legacy targets as inherited, constrains explicit profiles, and scopes rollback", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const migration = db as unknown as Kysely<unknown>;
      const now = nowIso();
      const authorId = randomUUID();
      const workId = randomUUID();
      const targetId = randomUUID();
      const profileId = "synthetic-book-quality";

      // Recreate an existing pre-0083 target, rather than inferring an assignment during upgrade.
      await down(migration);
      await db
        .insertInto("media_identities")
        .values([
          { id: authorId, kind: "author", created_at: now, updated_at: now },
          { id: workId, kind: "work", created_at: now, updated_at: now },
        ])
        .execute();
      await db
        .insertInto("authors")
        .values({
          identity_id: authorId,
          name: "Synthetic Policy Author",
          sort_name: "synthetic policy author",
          monitored: 0,
          added_at: now,
        })
        .execute();
      await db
        .insertInto("works")
        .values({
          identity_id: workId,
          author_identity_id: authorId,
          title: "Synthetic Policy Work",
          monitored: 0,
        })
        .execute();
      await db
        .insertInto("book_format_targets")
        .values({
          id: targetId,
          work_identity_id: workId,
          edition_id: null,
          format: "epub",
          requirement: "required",
          monitored: 1,
          state: "wanted",
          fulfilled_asset_id: null,
          last_evaluated_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const legacyTargets = await db
        .selectFrom("book_format_targets")
        .select(legacyTargetColumns)
        .execute();
      const identities = await db
        .selectFrom("media_identities")
        .selectAll()
        .orderBy("id")
        .execute();

      await up(migration);
      await addQualityProfile(db, profileId, now);
      expect(await db.selectFrom("book_format_targets").selectAll().execute()).toEqual(
        legacyTargets.map((target) => ({ ...target, quality_profile_id: null }))
      );

      await db
        .updateTable("book_format_targets")
        .set({ quality_profile_id: profileId } as never)
        .where("id", "=", targetId)
        .execute();
      expect(
        await db
          .selectFrom("book_format_targets")
          .select(["id", "quality_profile_id"] as never)
          .where("id", "=", targetId)
          .executeTakeFirstOrThrow()
      ).toEqual({ id: targetId, quality_profile_id: profileId });
      await expect(
        db.deleteFrom("quality_profiles").where("id", "=", profileId).execute()
      ).rejects.toThrow();
      await expect(
        db
          .updateTable("book_format_targets")
          .set({ quality_profile_id: "missing-synthetic-profile" } as never)
          .where("id", "=", targetId)
          .execute()
      ).rejects.toThrow();

      await down(migration);
      expect(
        await db.selectFrom("book_format_targets").select(legacyTargetColumns).execute()
      ).toEqual(legacyTargets);
      expect(await db.selectFrom("media_identities").selectAll().orderBy("id").execute()).toEqual(
        identities
      );
      await up(migration);
      expect(await db.selectFrom("book_format_targets").selectAll().execute()).toEqual(
        legacyTargets.map((target) => ({ ...target, quality_profile_id: null }))
      );
    } finally {
      await cleanup();
    }
  });
});
