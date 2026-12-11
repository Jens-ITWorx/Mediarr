import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AudiobookRepository,
  readAudiobookAcquisitionMaterial,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { ensureDefaultPolicies } from "./policy.js";
import {
  reviewAudiobookQualityAssignment,
  saveAudiobookQualityAssignment,
} from "./audiobookQualityAssignment.js";

for (const dialect of await testDialects()) {
  describe(`Audiobook quality assignment compatibility (${dialect.name})`, () => {
    let ctx: TestDbContext;
    let editionId: string;
    let profileId: string;

    beforeEach(async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      await ensureDefaultPolicies(db);
      const profile = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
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
      const author = await repo.findOrCreateAuthor({ name: "Compatibility Author" });
      const work = await repo.findOrCreateWork(author, { title: "Compatibility Work" });
      editionId = await repo.createEdition({ workIdentityId: work, qualityProfileId: profileId });
    });

    afterEach(async () => ctx.cleanup());

    const review = () => reviewAudiobookQualityAssignment(ctx.handle.db, editionId);
    const save = (
      value: Awaited<ReturnType<typeof review>>,
      authorize: (trx: Db) => Promise<void> = async () => {}
    ) =>
      saveAudiobookQualityAssignment(
        ctx.handle.db,
        editionId,
        {
          qualityProfileId: profileId,
          expectedRevision: value.revision,
          expectedPolicyRevision: value.policyRevision,
        },
        authorize
      );

    it("materializes legacy assignment as desired state without changing Edition material", async () => {
      const db = ctx.handle.db;
      const beforeEdition = await db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", editionId)
        .executeTakeFirstOrThrow();
      const beforeMaterial = await readAudiobookAcquisitionMaterial(db, editionId);
      const value = await review();
      const saved = await save(value);

      expect(saved.qualityProfileId).toBe(profileId);
      expect(await readAudiobookDesiredAssignment(db, editionId)).toMatchObject({
        source: "desired",
        sequence: 1,
        assignment: { qualityProfileId: profileId, rootFolderId: null, audioTarget: null },
      });
      expect(
        await db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", editionId)
          .executeTakeFirstOrThrow()
      ).toEqual(beforeEdition);
      expect(await readAudiobookAcquisitionMaterial(db, editionId)).toEqual(beforeMaterial);
    });

    it("reads the desired profile through the compatibility review", async () => {
      const db = ctx.handle.db;
      const rootFolderId = randomUUID();
      await db
        .insertInto("root_folders")
        .values({
          id: rootFolderId,
          domain: "audiobook",
          path: "/library/audio",
          label: "Audio",
          created_at: nowIso(),
        })
        .execute();
      const desired = await readAudiobookDesiredAssignment(db, editionId);
      await saveAudiobookDesiredAssignment(
        db,
        editionId,
        {
          expectedRevision: desired.revision,
          assignment: {
            qualityProfileId: profileId,
            rootFolderId,
            audioTarget: { version: 1, tier: "lossless", codec: "flac" },
          },
        },
        async () => {}
      );

      const value = await review();
      expect(value.currentQualityProfileId).toBe(profileId);
      expect(value.qualityProfileId).toBe(profileId);
      expect(value.resolvedProfileId).toBe(profileId);
      expect(value.audioPolicy.target).toMatchObject({ tier: "lossless", codec: "flac" });
    });

    it("preserves desired root and technical goal during profile-only save", async () => {
      const db = ctx.handle.db;
      const rootFolderId = randomUUID();
      await db
        .insertInto("root_folders")
        .values({
          id: rootFolderId,
          domain: "audiobook",
          path: "/library/audio",
          label: "Audio",
          created_at: nowIso(),
        })
        .execute();
      const before = await readAudiobookDesiredAssignment(db, editionId);
      await saveAudiobookDesiredAssignment(
        db,
        editionId,
        {
          expectedRevision: before.revision,
          assignment: {
            qualityProfileId: null,
            rootFolderId,
            audioTarget: { version: 1, tier: "lossless", codec: "flac" },
          },
        },
        async () => {}
      );
      const current = await review();
      const saved = await save(current);

      expect(saved.qualityProfileId).toBe(profileId);
      expect(await readAudiobookDesiredAssignment(db, editionId)).toMatchObject({
        assignment: {
          qualityProfileId: profileId,
          rootFolderId,
          audioTarget: { version: 1, tier: "lossless", codec: "flac" },
        },
      });
    });

    it("preserves desired sequence and timestamps on a profile no-op", async () => {
      const first = await save(await review());
      const before = await readAudiobookDesiredAssignment(ctx.handle.db, editionId);
      const again = await save(await review());
      const after = await readAudiobookDesiredAssignment(ctx.handle.db, editionId);

      expect(again.qualityProfileId).toBe(profileId);
      expect(after).toEqual(before);
      expect(first.revision).toBe(again.revision);
    });

    it("rejects stale desired state and policy revisions", async () => {
      const db = ctx.handle.db;
      const staleDesired = await review();
      const desired = await readAudiobookDesiredAssignment(db, editionId);
      await saveAudiobookDesiredAssignment(
        db,
        editionId,
        {
          expectedRevision: desired.revision,
          assignment: {
            ...desired.assignment,
            audioTarget: { version: 1, tier: "lossless", codec: "flac" },
          },
        },
        async () => {}
      );
      await expect(save(staleDesired)).rejects.toMatchObject({ statusCode: 409 });

      const stalePolicy = await review();
      await db
        .updateTable("quality_profiles")
        .set({
          audio_policy: JSON.stringify({
            version: 1,
            target: { version: 1, tier: "lossy", codec: "mp3" },
          }),
        })
        .where("id", "=", profileId)
        .execute();
      await expect(save(stalePolicy)).rejects.toMatchObject({ statusCode: 409 });
    });

    it.each(["representation", "history", "job", "grab"] as const)(
      "refuses profile-only writes when the Edition has %s",
      async (kind) => {
        const db = ctx.handle.db;
        if (kind === "representation")
          await new AudiobookRepository(db).createRepresentation({
            editionIdentityId: editionId,
            kind: "multi-file",
            source: "acquired",
          });
        if (kind === "history") {
          const planId = randomUUID();
          const now = nowIso();
          await db
            .insertInto("import_plans")
            .values({
              id: planId,
              status: "completed",
              plan: "{}",
              correlation_id: randomUUID(),
              created_at: now,
              updated_at: now,
              completed_at: now,
              error: null,
              op_count: 0,
            })
            .execute();
          await db
            .insertInto("audiobook_import_fulfillments")
            .values({
              plan_id: planId,
              edition_identity_id: editionId,
              payload: "{}",
              status: "completed",
              created_at: now,
              completed_at: now,
              representation_id: null,
            })
            .execute();
        }
        if (kind === "job") {
          await db
            .insertInto("jobs")
            .values({
              id: randomUUID(),
              type: "audiobooks.import",
              payload: JSON.stringify({ editionId }),
              status: "succeeded",
              priority: 0,
              attempt: 1,
              max_attempts: 3,
              backoff_base_ms: 1000,
              execution_generation: 0,
              run_at: nowIso(),
              queued_at: nowIso(),
              cancel_requested: 0,
              correlation_id: randomUUID(),
            })
            .execute();
        }
        if (kind === "grab") {
          await db
            .insertInto("grabs")
            .values({
              id: randomUUID(),
              release_title: "Retained grab",
              resource_ref: `audiobook-edition:${editionId}`,
              status: "completed",
              grabbed_at: nowIso(),
              correlation_id: randomUUID(),
            })
            .execute();
        }
        const value = await review();
        expect(value.editable).toBe(false);
        await expect(save(value)).rejects.toMatchObject({ statusCode: 409 });
        expect((await readAudiobookDesiredAssignment(db, editionId)).source).toBe("legacy");
      }
    );

    it("rolls back desired state when current authorization is revoked", async () => {
      const db = ctx.handle.db;
      const before = await readAudiobookDesiredAssignment(db, editionId);
      const value = await review();
      await expect(
        save(value, async (trx) => {
          await trx
            .updateTable("quality_profiles")
            .set({ name: "Changed during authorization" })
            .where("id", "=", profileId)
            .execute();
          throw Object.assign(new Error("authorization revoked"), { statusCode: 403 });
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(await readAudiobookDesiredAssignment(db, editionId)).toEqual(before);
    });
  });
}
