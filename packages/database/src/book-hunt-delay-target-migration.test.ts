import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down, up } from "./migrations/0082_book_hunt_delay_target.js";
import { testDialects } from "./testing.js";

const legacyColumns = [
  "id",
  "resource_ref",
  "slot_id",
  "slot_key",
  "representation_tag",
  "profile_id",
  "policy_fingerprint",
  "state",
  "next_at",
  "lease_until",
  "generation",
  "attempts",
  "reason",
  "correlation_id",
  "created_at",
  "updated_at",
] as const;

function legacyDelay(id: string, now: string) {
  return {
    id,
    resource_ref: "book-work:legacy-work",
    slot_id: null,
    slot_key: null,
    representation_tag: null,
    profile_id: "legacy-profile",
    policy_fingerprint: "synthetic-policy-fingerprint",
    state: "pending" as const,
    next_at: now,
    lease_until: null,
    generation: 2,
    attempts: 1,
    reason: "synthetic legacy delay",
    correlation_id: randomUUID(),
    created_at: now,
    updated_at: now,
  };
}

describe.each(await testDialects())("Book Hunt delay target migration [$name]", ({ create }) => {
  it("preserves legacy rows, persists exact new bindings, and never infers bindings on re-up", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const migration = db as unknown as Kysely<unknown>;
      const legacy = legacyDelay(randomUUID(), nowIso());

      // Remove 0082's binding column; later migrations' unrelated columns remain in place.
      await down(migration);
      await db
        .insertInto("acquisition_delays")
        .values(legacy as never)
        .execute();
      const legacyBefore = await db
        .selectFrom("acquisition_delays")
        .select(legacyColumns)
        .orderBy("id")
        .execute();
      expect(legacyBefore).toEqual([legacy]);
      const completeLegacyRows = await db.selectFrom("acquisition_delays").selectAll().execute();

      await up(migration);
      expect(await db.selectFrom("acquisition_delays").selectAll().execute()).toEqual(
        completeLegacyRows.map((row) => ({ ...row, book_target_id: null }))
      );

      const targetId = randomUUID();
      const newDelay = {
        ...legacyDelay(randomUUID(), nowIso()),
        resource_ref: "book-edition:synthetic-edition",
        book_target_id: targetId,
      };
      await db.insertInto("acquisition_delays").values(newDelay).execute();
      expect(
        await db
          .selectFrom("acquisition_delays")
          .select(["id", "book_target_id"])
          .where("id", "=", newDelay.id)
          .executeTakeFirstOrThrow()
      ).toEqual({ id: newDelay.id, book_target_id: targetId });

      const allOldFields = await db
        .selectFrom("acquisition_delays")
        .select(legacyColumns)
        .orderBy("id")
        .execute();
      const completeRows = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .orderBy("id")
        .execute();
      await down(migration);
      expect(
        await db.selectFrom("acquisition_delays").select(legacyColumns).orderBy("id").execute()
      ).toEqual(allOldFields);

      await up(migration);
      expect(await db.selectFrom("acquisition_delays").selectAll().orderBy("id").execute()).toEqual(
        completeRows.map((row) => ({ ...row, book_target_id: null }))
      );
    } finally {
      await cleanup();
    }
  });
});
