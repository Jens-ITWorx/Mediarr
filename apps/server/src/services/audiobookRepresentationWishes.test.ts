import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { ensureDefaultPolicies } from "./policy.js";
import {
  createAudiobookRepresentationWish,
  evaluateEditionCutoff,
  snapshotTransaction,
} from "./audiobookRepresentationWishes.js";

/**
 * Ledger #286 review P2-2: the Audio policy loader requires a consistent read snapshot. Cutoff
 * evaluation and wish creation must run in REPEATABLE READ on PostgreSQL, and a READ COMMITTED
 * caller must get an explicit `unavailable` state — never a silent "unknown".
 */
describe.each(await testDialects())("Audiobook cutoff read isolation [$name]", ({ create }) => {
  async function seed(db: Db) {
    await ensureDefaultPolicies(db);
    await db
      .updateTable("quality_profiles")
      .set({
        audio_policy: JSON.stringify({
          version: 1,
          target: { version: 1, tier: "lossless", codec: "flac" },
        }),
      })
      .execute();
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Isolation Author" });
    const work = await repo.findOrCreateWork(author, { title: "Isolation Audio" });
    const editionId = await repo.createEdition({ workIdentityId: work });
    await db
      .insertInto("audiobook_representations")
      .values({
        id: randomUUID(),
        edition_identity_id: editionId,
        kind: "single-file",
        container: "mpeg-audio",
        quality: null,
        source: "acquired",
        total_duration_seconds: 60,
        part_count: 1,
        is_default: 1,
        status: "filled",
        provenance: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    return editionId;
  }

  it("evaluates in a snapshot and creates the upgrade under its locks", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const editionId = await seed(db);
      expect((await evaluateEditionCutoff(db, editionId)).state).toBe("unmet");
      expect(
        (await snapshotTransaction(db, (trx) => evaluateEditionCutoff(trx, editionId))).state
      ).toBe("unmet");
      const wish = await createAudiobookRepresentationWish(db, {
        editionId,
        purpose: "upgrade",
        createdBy: null,
        authorize: async () => {},
      });
      expect(wish).toMatchObject({ purpose: "upgrade", label: "FLAC", status: "wanted" });
      if (isPostgresDb(db)) {
        const unavailable = await db
          .transaction()
          .setIsolationLevel("read committed")
          .execute((trx) => evaluateEditionCutoff(trx, editionId));
        expect(unavailable).toMatchObject({
          state: "unavailable",
          reason: expect.stringMatching(/consistent read snapshot/),
        });
      }
    } finally {
      await cleanup();
    }
  });

  it("rejects wish rows outside the schema contract", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const editionId = await seed(db);
      const row = {
        id: randomUUID(),
        edition_identity_id: editionId,
        purpose: "upgrade" as const,
        audio_target: null,
        label: "FLAC",
        source_representation_id: null,
        status: "wanted" as const,
        representation_id: null,
        reason: null,
        created_by: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      for (const bad of [
        { purpose: "replace" },
        { status: "done" },
        { status: "filled" },
        { purpose: "alternative", audio_target: null },
      ])
        await expect(
          db
            .insertInto("audiobook_representation_wishes")
            .values({ ...row, id: randomUUID(), ...bad } as typeof row)
            .execute()
        ).rejects.toThrow();
      expect(await db.selectFrom("audiobook_representation_wishes").select("id").execute()).toEqual(
        []
      );
    } finally {
      await cleanup();
    }
  });
});
