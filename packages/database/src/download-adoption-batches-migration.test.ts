import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "./index.js";
import { down, up } from "./migrations/0138_download_adoption_batches.js";
import { testDialects } from "./testing.js";

async function seedBatch(db: Db, id: string): Promise<void> {
  const now = nowIso();
  await db
    .insertInto("download_adoption_batches")
    .values({
      id,
      created_by: null,
      status: "proposed",
      created_at: now,
      updated_at: now,
      evidence_hash: "e".repeat(64),
    })
    .execute();
}

const item = (batchId: string, id: string, key: string) => ({
  id,
  batch_id: batchId,
  observation_id: `client:${id}`,
  client_id: "client",
  external_id: id,
  state: "proposed" as const,
  resource_ref: null,
  representation_slot_id: null,
  slot_key: null,
  candidates_json: "[]",
  reason_codes: "[]",
  evidence_hash: null,
  grab_id: null,
  idempotency_key: key,
  updated_at: nowIso(),
});

describe.each(await testDialects())(
  "Download adoption batches migration 0138 [$name]",
  ({ create }) => {
    it("creates batches/items with a unique per-item idempotency key and state checks", async () => {
      const { handle, cleanup } = await create();
      try {
        const db = handle.db;
        await seedBatch(db, "batch-1");
        await db
          .insertInto("download_adoption_batch_items")
          .values(item("batch-1", "a", "k1"))
          .execute();
        await expect(
          db
            .insertInto("download_adoption_batch_items")
            .values(item("batch-1", "b", "k1"))
            .execute()
        ).rejects.toThrow();
        await expect(
          db
            .insertInto("download_adoption_batch_items")
            .values({ ...item("batch-1", "c", "k3"), state: "applying" as never })
            .execute()
        ).rejects.toThrow();
        await expect(
          db
            .insertInto("download_adoption_batches")
            .values({
              id: "batch-2",
              created_by: null,
              status: "unknown" as never,
              created_at: nowIso(),
              updated_at: nowIso(),
              evidence_hash: "x",
            })
            .execute()
        ).rejects.toThrow();
        expect(await db.selectFrom("download_adoption_batch_items").select("id").execute()).toEqual(
          [{ id: "a" }]
        );
      } finally {
        await cleanup();
      }
    });

    it("round-trips down/up idempotently", async () => {
      const { handle, cleanup } = await create();
      try {
        const schema = handle.db as unknown as Kysely<unknown>;
        await down(schema);
        await down(schema);
        await up(schema);
        await up(schema);
        await seedBatch(handle.db, "batch-after");
        expect(
          await handle.db.selectFrom("download_adoption_batches").select("id").execute()
        ).toEqual([{ id: "batch-after" }]);
      } finally {
        await cleanup();
      }
    });
  }
);
