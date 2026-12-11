import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createPostgresTestDb, createSqliteTestDb } from "@mediarr/database/testing";
import {
  AudiobookRepository,
  audiobookImportBinding,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import {
  captureAudiobookAcquisitionTarget,
  readAudiobookDesiredAcquisitionScope,
} from "./services/audiobookAcquisitionTarget.js";
import { captureAudiobookSearchTarget } from "./services/audiobookSearchTarget.js";
import { ensureDefaultPolicies } from "./services/policy.js";

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    `Audio acquisition target (${dialect})`,
    () => {
      let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
      let editionId: string, ref: string, authorId: string, profileId: string;
      const root = path.resolve("fixture-library", "audio");
      beforeEach(async () => {
        const fixture =
          dialect === "sqlite" ? await createSqliteTestDb() : await createPostgresTestDb();
        if (!fixture) throw new Error("Requested PostgreSQL fixture unavailable");
        ctx = fixture;
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const profile = await db
          .selectFrom("quality_profiles")
          .select("id")
          .executeTakeFirstOrThrow();
        profileId = profile.id;
        await db
          .updateTable("quality_profiles")
          .set({
            audio_policy: JSON.stringify({
              version: 1,
              target: { version: 1, tier: "lossy", codec: "aac" },
            }),
          })
          .where("id", "=", profileId)
          .execute();
        const repo = new AudiobookRepository(db);
        authorId = await repo.findOrCreateAuthor({ name: "Fixture Author" });
        const workId = await repo.findOrCreateWork(authorId, { title: "Fixture Work" });
        editionId = await repo.createEdition({
          workIdentityId: workId,
          narrators: ["Fixture Narrator"],
        });
        ref = `audiobook-edition:${editionId}`;
      });
      afterEach(async () => ctx.cleanup());
      const capture = (authorize = async () => {}) =>
        captureAudiobookAcquisitionTarget(ctx.handle.db, ref, root, authorize);

      it("binds selected subroots and goals separately from legacy material, and rejects root escape", async () => {
        const db = ctx.handle.db;
        const rootId = randomUUID();
        const selected = path.join(root, "Preferred");
        await db
          .insertInto("root_folders")
          .values({
            id: rootId,
            domain: "audiobook",
            path: selected,
            label: "Desired fixture",
            created_at: nowIso(),
          })
          .execute();
        const before = await readAudiobookDesiredAssignment(db, editionId);
        const saved = await saveAudiobookDesiredAssignment(
          db,
          editionId,
          {
            expectedRevision: before.revision,
            assignment: { qualityProfileId: null, rootFolderId: rootId, audioTarget: null },
          },
          async () => {}
        );
        const captured = await capture();
        expect(captured.libraryRoot).toBe(selected);
        expect(captured.desiredAssignment?.sequence).toBe(saved.sequence);
        const scope = await readAudiobookDesiredAcquisitionScope(db, editionId, root);
        expect(scope?.desiredAssignment).toEqual(captured.desiredAssignment);
        await db
          .updateTable("audiobook_editions")
          .set({ updated_at: "2026-10-18T10:00:00.000Z", total_duration_seconds: 240 })
          .where("identity_id", "=", editionId)
          .execute();
        const filled = await capture();
        expect(filled.desiredAssignment).toEqual(captured.desiredAssignment);
        expect(filled.materialBindingSha256).not.toBe(captured.materialBindingSha256);
        const legacy = await captureAudiobookAcquisitionTarget(db, ref, root, async () => {}, {
          legacy: true,
        });
        expect(legacy.libraryRoot).toBe(root);
        expect(legacy.desiredAssignment).toBeUndefined();
        await db
          .updateTable("root_folders")
          .set({ path: path.resolve(root, "..", "outside") })
          .where("id", "=", rootId)
          .execute();
        await expect(capture()).rejects.toMatchObject({ statusCode: 409 });
        await expect(readAudiobookDesiredAcquisitionScope(db, editionId, root)).rejects.toThrow();
      });

      it("uses an explicit desired profile and explicit default independently of the historical profile", async () => {
        const db = ctx.handle.db;
        const template = await db
          .selectFrom("quality_profiles")
          .selectAll()
          .where("id", "=", profileId)
          .executeTakeFirstOrThrow();
        const selectedProfileId = randomUUID();
        await db
          .insertInto("quality_profiles")
          .values({
            ...template,
            id: selectedProfileId,
            name: "Desired Audio fixture",
            created_at: nowIso(),
            audio_policy: JSON.stringify({
              version: 1,
              target: { version: 1, tier: "lossless", codec: "flac" },
            }),
          })
          .execute();
        const originalMaterial = await audiobookImportBinding(db, editionId, 2);
        const before = await readAudiobookDesiredAssignment(db, editionId);
        const saved = await saveAudiobookDesiredAssignment(
          db,
          editionId,
          {
            expectedRevision: before.revision,
            assignment: {
              qualityProfileId: selectedProfileId,
              rootFolderId: null,
              audioTarget: null,
            },
          },
          async () => {}
        );
        const selected = await capture();
        expect(selected.qualityProfileId).toBe(selectedProfileId);
        expect(selected.policy.profileId).toBe(selectedProfileId);
        expect(selected.policy.audioPolicy?.target.tier).toBe("lossless");
        expect(await audiobookImportBinding(db, editionId, 2)).toBe(originalMaterial);
        await saveAudiobookDesiredAssignment(
          db,
          editionId,
          {
            expectedRevision: saved.revision,
            assignment: { qualityProfileId: null, rootFolderId: null, audioTarget: null },
          },
          async () => {}
        );
        const defaults = await capture();
        expect(defaults.qualityProfileId).toBeNull();
        expect(defaults.policy.profileId).toBe(profileId);
        expect(defaults.desiredAssignment).not.toEqual(selected.desiredAssignment);
        expect(await audiobookImportBinding(db, editionId, 2)).toBe(originalMaterial);
      });

      it("uses desired technical goals without rewriting the historical material binding", async () => {
        const db = ctx.handle.db;
        const material = await audiobookImportBinding(db, editionId, 2);
        const desired = await readAudiobookDesiredAssignment(db, editionId);
        await saveAudiobookDesiredAssignment(
          db,
          editionId,
          {
            expectedRevision: desired.revision,
            assignment: {
              qualityProfileId: null,
              rootFolderId: null,
              audioTarget: { version: 1, tier: "lossless", codec: "flac" },
            },
          },
          async () => {}
        );
        const result = await capture();
        expect(result.policy.audioPolicy?.target).toEqual({
          version: 1,
          tier: "lossless",
          codec: "flac",
        });
        expect(result.qualityProfileId).toBeNull();
        expect(await audiobookImportBinding(db, editionId, 2)).toBe(material);
        expect(result.materialBindingSha256).toBe(
          createHash("sha256").update(material).digest("hex")
        );
      });

      it("combines the exact existing search decision and V2 import binding on one transaction", async () => {
        const db = ctx.handle.db;
        const transactions: unknown[] = [];
        const result = await captureAudiobookAcquisitionTarget(db, ref, root, async (trx) => {
          expect(trx.isTransaction).toBe(true);
          transactions.push(trx);
        });
        const search = await captureAudiobookSearchTarget(db, ref, async () => {});
        expect(result).toMatchObject({
          editionId,
          qualityProfileId: null,
          monitored: true,
          libraryRoot: root,
          policy: search.policy,
          target: search.target,
          intent: search.intent,
          materialBindingSha256: createHash("sha256")
            .update(await audiobookImportBinding(db, editionId, 2))
            .digest("hex"),
        });
        expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
        expect(new Set(transactions).size).toBe(1);
        expect(transactions.length).toBeGreaterThanOrEqual(2);
        expect(result.matcher.nonVideo).toBe(true);
      });
      it("retains explicit profile identity and false family monitoring for automatic admission", async () => {
        const db = ctx.handle.db;
        await db
          .updateTable("audiobook_editions")
          .set({ quality_profile_id: profileId })
          .where("identity_id", "=", editionId)
          .execute();
        await db
          .updateTable("authors")
          .set({ monitored: 0 })
          .where("identity_id", "=", authorId)
          .execute();
        expect(await capture()).toMatchObject({ qualityProfileId: profileId, monitored: false });
      });
      it("changes its revision for non-title import metadata edits", async () => {
        const before = await capture();
        await ctx.handle.db
          .updateTable("audiobook_editions")
          .set({ publisher: "Changed publisher" })
          .where("identity_id", "=", editionId)
          .execute();
        expect((await capture()).fingerprint).not.toBe(before.fingerprint);
      });
      it("changes its revision for the registered library root", async () => {
        const before = await capture();
        const after = await captureAudiobookAcquisitionTarget(
          ctx.handle.db,
          ref,
          path.resolve("other-audio"),
          async () => {}
        );
        expect(after.fingerprint).not.toBe(before.fingerprint);
      });
      it.each(["relative/audio", "", `${root}\0bad`])(
        "refuses invalid root %j before reading authority",
        async (bad) => {
          let calls = 0;
          await expect(
            captureAudiobookAcquisitionTarget(ctx.handle.db, ref, bad, async () => {
              calls++;
            })
          ).rejects.toThrow();
          expect(calls).toBe(0);
        }
      );
      it("preserves current authorization failures", async () => {
        const denied = new Error("current authority lost");
        await expect(
          capture(async () => {
            throw denied;
          })
        ).rejects.toBe(denied);
      });
      it("refuses missing audio policy rather than using video defaults", async () => {
        await ctx.handle.db
          .updateTable("quality_profiles")
          .set({ audio_policy: null })
          .where("id", "=", profileId)
          .execute();
        await expect(capture()).rejects.toMatchObject({ statusCode: 409 });
      });
    }
  );
}
