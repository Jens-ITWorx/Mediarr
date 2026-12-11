import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { testDialects } from "./testing.js";
import { up, down } from "./migrations/0145_integrity_duplicate_assessments.js";

describe.each(await testDialects())("duplicate assessment migration [$name]", ({ create }) => {
  it("retains typed audit without requiring live assets/actor and enforces pair/generation uniqueness", async () => {
    const ctx = await create();
    const db = ctx.handle.db;
    try {
      const id = randomUUID(),
        eventId = randomUUID(),
        at = nowIso();
      const [low, high] = [randomUUID(), randomUUID()].sort();
      const head = {
        id,
        low_asset_id: low!,
        high_asset_id: high!,
        generation: 1,
        current_event_id: eventId,
        privacy_scope: "public" as const,
        created_at: at,
        updated_at: at,
      };
      await db.insertInto("integrity_duplicate_assessments").values(head).execute();
      await db
        .insertInto("integrity_duplicate_assessment_events")
        .values({
          id: eventId,
          assessment_id: id,
          generation: 1,
          classification: "unresolved",
          reason_code: "insufficient_evidence",
          actor_id: randomUUID(),
          reviewed_at: at,
          evidence_schema_version: 1,
          evidence_hash: "a".repeat(64),
          evidence_snapshot: "{}",
          request_id: randomUUID(),
          request_hash: "b".repeat(64),
          previous_event_id: null,
        })
        .execute();
      await expect(
        db
          .insertInto("integrity_duplicate_assessments")
          .values({ ...head, id: randomUUID() })
          .execute()
      ).rejects.toThrow();
      await expect(
        db
          .updateTable("integrity_duplicate_assessments")
          .set({ generation: 0 })
          .where("id", "=", id)
          .execute()
      ).rejects.toThrow();
      await expect(
        db
          .updateTable("integrity_duplicate_assessment_events")
          .set({ classification: "keep_distinct", reason_code: "possible_redundant_copy" })
          .where("id", "=", eventId)
          .execute()
      ).rejects.toThrow();
      expect(
        await db.selectFrom("integrity_duplicate_assessment_events").select("id").execute()
      ).toEqual([{ id: eventId }]);
      await expect(down(db)).rejects.toThrow("retain the audit tables");
      expect(
        await db.selectFrom("integrity_duplicate_assessment_events").select("id").execute()
      ).toEqual([{ id: eventId }]);
      // Explicitly remove only this test's own synthetic rows to exercise an empty-schema rollback.
      await db.deleteFrom("integrity_duplicate_assessment_events").execute();
      await db.deleteFrom("integrity_duplicate_assessments").execute();
      await down(db);
      await expect(
        db.selectFrom("integrity_duplicate_assessments").select("id").execute()
      ).rejects.toThrow();
      await up(db);
      expect(await db.selectFrom("integrity_duplicate_assessments").selectAll().execute()).toEqual(
        []
      );
    } finally {
      await ctx.cleanup();
    }
  });
});
