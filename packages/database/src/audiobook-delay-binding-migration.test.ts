import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { migrations } from "./migrate.js";
import { testDialects } from "./testing.js";

for (const dialect of await testDialects()) {
  it(`adds bounded nullable Audio delay authority without rewriting legacy rows [${dialect.name}]`, async () => {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const migration = migrations["0104_audiobook_delay_bindings"];
    if (!migration) throw new Error("Audio delay binding migration is not registered");
    const id = randomUUID();
    const stamp = new Date().toISOString();
    try {
      await migration.down!(db);
      await db
        .insertInto("acquisition_delays")
        .values({
          id,
          resource_ref: "movie:legacy-delay",
          slot_id: null,
          slot_key: null,
          representation_tag: null,
          profile_id: "historical-profile",
          policy_fingerprint: "f".repeat(64),
          state: "pending",
          next_at: stamp,
          lease_until: null,
          generation: 0,
          attempts: 0,
          reason: "legacy",
          correlation_id: randomUUID(),
          created_at: stamp,
          updated_at: stamp,
          book_target_id: null,
        })
        .execute();
      await migration.up(db);
      const legacy = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(legacy.audiobook_binding).toBeNull();
      const valid = JSON.stringify({
        version: 1,
        editionId: randomUUID(),
        manual: false,
        materialBindingSha256: "a".repeat(64),
        libraryRoot: "C:\\Audio",
      });
      await db
        .updateTable("acquisition_delays")
        .set({ audiobook_binding: valid })
        .where("id", "=", id)
        .execute();
      await expect(
        db
          .updateTable("acquisition_delays")
          .set({ audiobook_binding: "x".repeat(8193) })
          .where("id", "=", id)
          .execute()
      ).rejects.toThrow();
      await expect(
        db
          .updateTable("acquisition_delays")
          .set({ audiobook_binding: "\u00e9".repeat(4097) })
          .where("id", "=", id)
          .execute()
      ).rejects.toThrow();
      await expect(migration.down!(db)).rejects.toThrow(/retained.*Audio.*binding/i);
      expect(
        (
          await db
            .selectFrom("acquisition_delays")
            .select("audiobook_binding")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).audiobook_binding
      ).toBe(valid);
    } finally {
      await ctx.cleanup();
    }
  });

  it(`allows migration downgrade only when Audio bindings are null [${dialect.name}]`, async () => {
    const ctx = await dialect.create();
    try {
      await migrations["0104_audiobook_delay_bindings"]!.down!(ctx.handle.db);
      await migrations["0104_audiobook_delay_bindings"]!.up!(ctx.handle.db);
      expect(
        await ctx.handle.db.selectFrom("acquisition_delays").select("audiobook_binding").execute()
      ).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  if (dialect.name === "postgres")
    it("rejects stale repeatable-read downgrade after a concurrent binding appears", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const id = randomUUID(),
        stamp = new Date().toISOString();
      try {
        await db
          .transaction()
          .setIsolationLevel("repeatable read")
          .execute(async (trx) => {
            await trx.selectFrom("acquisition_delays").select("id").execute();
            await db
              .insertInto("acquisition_delays")
              .values({
                id,
                resource_ref: `audiobook-edition:${randomUUID()}`,
                book_target_id: null,
                audiobook_binding: "retained concurrent binding",
                slot_id: null,
                slot_key: null,
                representation_tag: null,
                profile_id: "historical-profile",
                policy_fingerprint: "f".repeat(64),
                state: "pending",
                next_at: stamp,
                lease_until: null,
                generation: 0,
                attempts: 0,
                reason: "concurrent fixture",
                correlation_id: randomUUID(),
                created_at: stamp,
                updated_at: stamp,
              })
              .execute();
            await expect(migrations["0104_audiobook_delay_bindings"]!.down!(trx)).rejects.toThrow(
              /fresh read-committed transaction/i
            );
          });
        expect(
          (
            await db
              .selectFrom("acquisition_delays")
              .select("audiobook_binding")
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).audiobook_binding
        ).toBe("retained concurrent binding");
      } finally {
        await ctx.cleanup();
      }
    });
}
