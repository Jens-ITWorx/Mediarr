import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { Outbox } from "./outbox.js";

for (const dialect of await testDialects())
  describe(`outbox retry resilience [${dialect.name}]`, () => {
    it("keeps default deliveries recoverable for over an hour instead of dead-lettering a brief outage", async () => {
      const database = await dialect.create();
      vi.useFakeTimers({ toFake: ["Date"] });
      const started = Date.now();
      try {
        const outbox = new Outbox(database.handle.db);
        outbox.registerDeliverer("mediaserver.refresh", async () => {
          throw new Error("Synthetic offline endpoint");
        });
        const id = await outbox.enqueue("mediaserver.refresh", {});
        for (let attempt = 1; attempt <= 8; attempt++) {
          await outbox.dispatchOnce();
          const row = (await outbox.get(id))!;
          expect(row.attempt).toBe(attempt);
          expect(row.max_attempts).toBe(8);
          expect(row.status).toBe(attempt === 8 ? "dead" : "pending");
          if (attempt < 8) vi.setSystemTime(Date.parse(row.next_attempt_at));
        }
        expect(Date.now() - started).toBe(3_810_000);
      } finally {
        vi.useRealTimers();
        await database.cleanup();
      }
    });

    it("commits dead-letter notification with the exact transition and recovers after an observer failure", async () => {
      const database = await dialect.create(),
        db = database.handle.db;
      const outbox = new Outbox(db);
      let fail = true;
      outbox.registerDeliverer("tdarr.scan", async () => {
        throw new Error("Synthetic offline endpoint");
      });
      outbox.setDeadLetterObserver(async (trx, delivery) => {
        expect(trx.isTransaction).toBe(true);
        expect(delivery).not.toHaveProperty("payload");
        await trx
          .insertInto("app_settings")
          .values({
            key: `synthetic-dead:${delivery.id}`,
            value: delivery.kind,
            updated_at: new Date().toISOString(),
          })
          .execute();
        if (fail) throw new Error("Synthetic Attention persistence failure");
      });
      try {
        const id = await outbox.enqueue(
          "tdarr.scan",
          { privatePath: "never exposed to observer" },
          { maxAttempts: 1 }
        );
        await expect(outbox.dispatchOnce()).rejects.toThrow(
          "Synthetic Attention persistence failure"
        );
        expect((await outbox.get(id))!.status).toBe("delivering");
        expect(
          await db
            .selectFrom("app_settings")
            .select("key")
            .where("key", "=", `synthetic-dead:${id}`)
            .executeTakeFirst()
        ).toBeUndefined();
        fail = false;
        await db
          .updateTable("outbox")
          .set({ claimed_at: new Date(Date.now() - 120_000).toISOString() })
          .where("id", "=", id)
          .execute();
        expect(await outbox.recoverStalled()).toBe(1);
        expect((await outbox.get(id))!.status).toBe("dead");
        expect(await outbox.recoverStalled()).toBe(0);
        expect(
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", `synthetic-dead:${id}`)
            .executeTakeFirstOrThrow()
        ).toEqual({ value: "tdarr.scan" });
      } finally {
        await database.cleanup();
      }
    });

    it("also reports malformed persisted deliveries and caps custom retry backoff", async () => {
      const database = await dialect.create(),
        db = database.handle.db;
      const outbox = new Outbox(db, { maxBackoffMs: 60_000 });
      const dead: string[] = [];
      outbox.setDeadLetterObserver(async (_trx, delivery) => {
        dead.push(delivery.id);
      });
      try {
        const malformed = await outbox.enqueue("mediaserver.refresh", {});
        await db
          .updateTable("outbox")
          .set({ payload: "{malformed" })
          .where("id", "=", malformed)
          .execute();
        await outbox.dispatchOnce();
        expect(dead).toEqual([malformed]);
        const retry = await outbox.enqueue("tdarr.scan", {}, { maxAttempts: 100 });
        await db.updateTable("outbox").set({ attempt: 50 }).where("id", "=", retry).execute();
        await outbox.dispatchOnce();
        const row = (await outbox.get(retry))!;
        expect(row.status).toBe("pending");
        expect(Date.parse(row.next_attempt_at) - Date.now()).toBeGreaterThan(55_000);
        expect(Date.parse(row.next_attempt_at) - Date.now()).toBeLessThanOrEqual(60_000);
      } finally {
        await database.cleanup();
      }
    });
  });
