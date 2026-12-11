import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { nowIso, sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  approveAudiobookImportRecoveryRoot,
  reviewAudiobookImportRecoveryRoot,
} from "./audiobookImportRecoveryRoot.js";

for (const dialect of await testDialects()) {
  describe(`Audio historical recovery root (${dialect.name})`, () => {
    let ctx: TestDbContext, db: Db, editionId: string, planId: string;
    const configured = path.resolve("fixture-audio");
    const selected = path.join(configured, "selected");
    const permit = vi.fn(async (_root: string) => {});
    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
      permit.mockClear();
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Recovery Author" });
      const work = await repo.findOrCreateWork(author, { title: "Recovery Work" });
      editionId = await repo.createEdition({ workIdentityId: work });
      planId = randomUUID();
      await db
        .insertInto("import_plans")
        .values({
          id: planId,
          status: "completed",
          plan: "{}",
          correlation_id: randomUUID(),
          created_at: nowIso(),
          updated_at: nowIso(),
          completed_at: nowIso(),
          error: null,
          op_count: 0,
        })
        .execute();
      await db
        .insertInto("audiobook_import_fulfillments")
        .values({
          plan_id: planId,
          edition_identity_id: editionId,
          payload: JSON.stringify({ libraryRoot: selected }),
          status: "pending",
          representation_id: null,
          created_at: nowIso(),
          completed_at: null,
        })
        .execute();
    });
    afterEach(async () => ctx.cleanup());
    async function register(root = selected, domain = "audiobook") {
      const id = randomUUID();
      await db
        .insertInto("root_folders")
        .values({
          id,
          domain,
          path: root,
          label: "Recovery",
          created_at: nowIso(),
        })
        .execute();
      return id;
    }
    const review = (database = db) =>
      reviewAudiobookImportRecoveryRoot(database, planId, editionId, configured, permit);

    it("uses the original recipe root without reading the current desired assignment", async () => {
      const registrationId = await register();
      const before = await db.selectFrom("audiobook_import_fulfillments").selectAll().execute();
      const result = await review();
      expect(result.libraryRoot).toBe(selected);
      expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
      expect(permit).toHaveBeenCalledWith(selected);
      expect(
        (await approveAudiobookImportRecoveryRoot(db, selected, configured, permit)).registrationId
      ).toBe(registrationId);
      expect(await db.selectFrom("audiobook_import_fulfillments").selectAll().execute()).toEqual(
        before
      );
      expect(await db.selectFrom("audiobook_desired_assignments").selectAll().execute()).toEqual(
        []
      );
    });
    it("allows the configured default without a metadata registration but still checks physical approval", async () => {
      expect(
        await approveAudiobookImportRecoveryRoot(db, configured, configured, permit)
      ).toMatchObject({ libraryRoot: configured, registrationId: null });
      expect(permit).toHaveBeenCalledWith(configured);
    });
    it("refuses unregistered and wrong-domain subroots", async () => {
      await expect(review()).rejects.toMatchObject({ statusCode: 409 });
      await register(selected, "music");
      await expect(review()).rejects.toMatchObject({ statusCode: 409 });
    });
    it.each(["relative-root", `${configured}-sibling`, `${selected}\0bad`])(
      "refuses invalid or outside root %s before physical approval",
      async (root) => {
        await expect(
          approveAudiobookImportRecoveryRoot(db, root, configured, permit)
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(permit).not.toHaveBeenCalled();
      }
    );
    it("does not treat registration as physical writable-root approval", async () => {
      await register();
      permit.mockRejectedValueOnce(new Error("physical root unavailable"));
      await expect(review()).rejects.toMatchObject({ statusCode: 409 });
    });
    it("binds the exact payload and registration identity", async () => {
      const id = await register();
      const before = await review();
      await db
        .updateTable("audiobook_import_fulfillments")
        .set({ payload: JSON.stringify({ libraryRoot: selected, evidence: "changed" }) })
        .where("plan_id", "=", planId)
        .execute();
      expect((await review()).revision).not.toBe(before.revision);
      await db.deleteFrom("root_folders").where("id", "=", id).execute();
      await expect(review()).rejects.toMatchObject({ statusCode: 409 });
      await register();
      expect((await review()).revision).not.toBe(before.revision);
    });
    it("refuses another Edition and oversized or malformed recipe evidence", async () => {
      await register();
      await expect(
        reviewAudiobookImportRecoveryRoot(db, planId, randomUUID(), configured, permit)
      ).rejects.toMatchObject({ statusCode: 409 });
      for (const payload of [
        "{",
        "[]",
        JSON.stringify({ libraryRoot: selected, padding: "x".repeat(262144) }),
      ]) {
        await db
          .updateTable("audiobook_import_fulfillments")
          .set({ payload })
          .where("plan_id", "=", planId)
          .execute();
        await expect(review()).rejects.toMatchObject({ statusCode: 409 });
      }
    });
    it("can recheck the same immutable recipe inside the metadata transaction", async () => {
      await register();
      const before = await review();
      await db.transaction().execute(async (trx) => {
        expect(await review(trx)).toEqual(before);
      });
    });
    if (dialect.name === "postgres") {
      it("retains registration against an independent DELETE until recovery commits", async () => {
        const id = await register();
        await db.transaction().execute(async (trx) => {
          await review(trx);
          await expect(
            db.transaction().execute(async (writer) => {
              await sql`set local lock_timeout = '100ms'`.execute(writer);
              await writer.deleteFrom("root_folders").where("id", "=", id).execute();
            })
          ).rejects.toMatchObject({ code: "55P03" });
        });
        await db.deleteFrom("root_folders").where("id", "=", id).execute();
        await expect(review()).rejects.toMatchObject({ statusCode: 409 });
      });
      it("returns a recoverable conflict when independent root removal already owns the row", async () => {
        const id = await register();
        await db.transaction().execute(async (writer) => {
          await writer.deleteFrom("root_folders").where("id", "=", id).execute();
          await expect(db.transaction().execute((reader) => review(reader))).rejects.toMatchObject({
            statusCode: 409,
          });
        });
        await expect(review()).rejects.toMatchObject({ statusCode: 409 });
      });
    }
  });
}
