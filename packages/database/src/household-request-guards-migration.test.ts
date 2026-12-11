import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down, up } from "./migrations/0151_household_request_guards.js";
import { testDialects } from "./testing.js";

const dialects = await testDialects();

describe.each(dialects)("household request guards migration [$name]", ({ create }) => {
  it("closes duplicate open requests (oldest kept, nothing deleted) and then enforces one", async () => {
    const { handle, cleanup } = await create();
    try {
      await down(handle.db as unknown as Kysely<unknown>);
      const db = handle.db;
      const userId = randomUUID();
      const now = nowIso();
      await db
        .insertInto("users")
        .values({
          id: userId,
          username: `requester-${randomUUID()}`,
          password_hash: "not-used",
          role: "user",
          created_at: now,
          updated_at: now,
          disabled_at: null,
        })
        .execute();
      const request = (id: string, createdAt: string, status: "pending" | "approved") => ({
        id,
        user_id: userId,
        domain: "movie" as const,
        title: "Dune",
        year: null,
        tmdb_id: "438631",
        note: null,
        status,
        entity_id: null,
        decided_by: null,
        decided_at: null,
        decision_reason: null,
        available_at: null,
        notified_at: null,
        created_at: createdAt,
        updated_at: createdAt,
      });
      await db
        .insertInto("media_requests")
        .values([
          request("r-old", "2026-11-01T00:00:00.000Z", "pending"),
          request("r-mid", "2026-11-02T00:00:00.000Z", "approved"),
          request("r-new", "2026-11-03T00:00:00.000Z", "pending"),
        ])
        .execute();

      await up(db as unknown as Kysely<unknown>);

      const rows = await db
        .selectFrom("media_requests")
        .select(["id", "status", "decision_reason"])
        .orderBy("created_at")
        .execute();
      expect(rows).toEqual([
        { id: "r-old", status: "pending", decision_reason: null },
        { id: "r-mid", status: "declined", decision_reason: "duplicate_request" },
        { id: "r-new", status: "declined", decision_reason: "duplicate_request" },
      ]);
      await expect(
        db.insertInto("media_requests").values(request("r-again", now, "pending")).execute()
      ).rejects.toThrow();
      // a closed request does not block a new one
      await db.updateTable("media_requests").set({ status: "available" }).where("id", "=", "r-old").execute();
      await db.insertInto("media_requests").values(request("r-again", now, "pending")).execute();
    } finally {
      await cleanup();
    }
  });
});
