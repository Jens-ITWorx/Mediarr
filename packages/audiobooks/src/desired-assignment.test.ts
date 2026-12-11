import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { AudiobookRepository } from "./repository.js";
import { audiobookImportBinding } from "./fulfillment.js";
import { readGenerationAuthority } from "./generation-authority.js";
import {
  readAudiobookDesiredAssignment as read,
  saveAudiobookDesiredAssignment as save,
} from "./desired-assignment.js";

for (const dialect of await testDialects()) {
  describe(dialect.name, () => {
    let ctx: TestDbContext,
      db: Db,
      editionId: string,
      legacyProfileId: string,
      profileId: string,
      rootId: string;
    const defaults = { qualityProfileId: null, rootFolderId: null, audioTarget: null };
    const permit = async () => {};
    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
      legacyProfileId = randomUUID();
      profileId = randomUUID();
      rootId = randomUUID();
      for (const id of [legacyProfileId, profileId]) {
        await db
          .insertInto("quality_profiles")
          .values({
            id,
            name: id,
            items: "[]",
            cutoff: "WEBDL-1080p",
            upgrades_allowed: 1,
            min_format_score: 0,
            cutoff_format_score: null,
            format_scores: "{}",
            size_limits: "{}",
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          })
          .execute();
      }
      await db
        .insertInto("root_folders")
        .values({
          id: rootId,
          domain: "audiobook",
          path: "/fixture/audio",
          label: "Audio",
          created_at: "2026-01-01T00:00:00.000Z",
        })
        .execute();
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Desired author" });
      const work = await repo.findOrCreateWork(author, { title: "Desired work" });
      editionId = await repo.createEdition({
        workIdentityId: work,
        qualityProfileId: legacyProfileId,
      });
    });
    afterEach(async () => ctx.cleanup());
    const rows = () => db.selectFrom("audiobook_desired_assignments").selectAll().execute();
    const update = async (assignment: object = defaults) =>
      save(
        db,
        editionId,
        { expectedRevision: (await read(db, editionId)).revision, assignment },
        permit
      );

    it("inherits legacy exactly without writing and distinguishes explicit all-null defaults", async () => {
      const before = await db.selectFrom("audiobook_editions").selectAll().execute();
      const legacy = await read(db, editionId);
      expect(legacy).toMatchObject({
        source: "legacy",
        sequence: 0,
        assignment: { ...defaults, qualityProfileId: legacyProfileId },
        createdAt: null,
        updatedAt: null,
      });
      expect(await rows()).toEqual([]);
      const desired = await update();
      expect(desired).toMatchObject({ source: "desired", sequence: 1, assignment: defaults });
      expect(desired.revision).not.toBe(legacy.revision);
      expect(await db.selectFrom("audiobook_editions").selectAll().execute()).toEqual(before);
    });

    it("uses CAS, preserves no-ops, and advances the sequence and future timestamp monotonically", async () => {
      const first = await update({
        ...defaults,
        qualityProfileId: profileId,
        rootFolderId: rootId,
      });
      expect(await update(first.assignment)).toEqual(first);
      const future = new Date(Date.now() + 60000).toISOString();
      await db.updateTable("audiobook_desired_assignments").set({ updated_at: future }).execute();
      const current = await read(db, editionId);
      const second = await save(
        db,
        editionId,
        {
          expectedRevision: current.revision,
          assignment: {
            ...current.assignment,
            audioTarget: { version: 1, tier: "lossless", codec: "flac" },
          },
        },
        permit
      );
      expect(second.sequence).toBe(2);
      expect(second.createdAt).toBe(first.createdAt);
      expect(Date.parse(second.updatedAt!)).toBeGreaterThan(Date.parse(future));
      const retained = await rows();
      await expect(
        save(db, editionId, { expectedRevision: current.revision, assignment: defaults }, permit)
      ).rejects.toThrow(/changed/);
      expect(await rows()).toEqual(retained);
      const third = await update(first.assignment);
      expect(third.sequence).toBe(3);
      expect(third.revision).not.toBe(first.revision);
    });

    it("invalidates a no-row review when the inherited legacy profile changes", async () => {
      const before = await read(db, editionId);
      await db
        .updateTable("audiobook_editions")
        .set({ quality_profile_id: profileId })
        .where("identity_id", "=", editionId)
        .execute();
      await expect(
        save(db, editionId, { expectedRevision: before.revision, assignment: defaults }, permit)
      ).rejects.toThrow(/changed/);
      expect(await rows()).toEqual([]);
    });

    it("admits only one of two concurrent saves with the same reviewed revision", async () => {
      const expectedRevision = (await read(db, editionId)).revision;
      const results = await Promise.allSettled([
        save(db, editionId, { expectedRevision, assignment: defaults }, permit),
        save(
          db,
          editionId,
          { expectedRevision, assignment: { ...defaults, rootFolderId: rootId } },
          permit
        ),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(await rows()).toHaveLength(1);
      expect((await rows())[0]!.revision).toBe(1);
    });

    it.each([1, 2])(
      "rolls back every desired write after authorization loss at grant %s",
      async (at) => {
        const revision = (await read(db, editionId)).revision;
        let grants = 0;
        await expect(
          save(db, editionId, { expectedRevision: revision, assignment: defaults }, async (trx) => {
            expect(trx.isTransaction).toBe(true);
            if (++grants === at) throw new Error("authority lost");
          })
        ).rejects.toThrow("authority lost");
        expect(grants).toBe(at);
        expect(await rows()).toEqual([]);
        expect((await read(db, editionId)).revision).toBe(revision);
      }
    );

    it("rolls back late legacy or desired-row drift introduced during final authorization", async () => {
      for (const table of ["legacy", "desired"] as const) {
        const revision = (await read(db, editionId)).revision;
        let grants = 0;
        await expect(
          save(db, editionId, { expectedRevision: revision, assignment: defaults }, async (trx) => {
            if (++grants !== 2) return;
            if (table === "legacy")
              await trx
                .updateTable("audiobook_editions")
                .set({ quality_profile_id: profileId })
                .where("identity_id", "=", editionId)
                .execute();
            else
              await trx
                .updateTable("audiobook_desired_assignments")
                .set({ created_at: "2000-01-01T00:00:00.000Z" })
                .execute();
          })
        ).rejects.toThrow(/changed/);
        expect(await rows()).toEqual([]);
        expect((await read(db, editionId)).revision).toBe(revision);
      }
    });

    it("refuses unavailable profiles and missing or wrong-domain registered roots", async () => {
      await expect(update({ ...defaults, qualityProfileId: randomUUID() })).rejects.toThrow();
      await expect(update({ ...defaults, rootFolderId: randomUUID() })).rejects.toThrow(
        /registered/
      );
      await db
        .updateTable("root_folders")
        .set({ domain: "movie" })
        .where("id", "=", rootId)
        .execute();
      await expect(update({ ...defaults, rootFolderId: rootId })).rejects.toThrow(/registered/);
      expect(await rows()).toEqual([]);
    });

    it("refuses malformed persisted goals and exhausted revisions without defaulting or overwriting", async () => {
      await update();
      for (const audio_target of ["not json", "null", '{"version":1,"tier":"unknown"}']) {
        await db.updateTable("audiobook_desired_assignments").set({ audio_target }).execute();
        await expect(read(db, editionId)).rejects.toThrow(/changed/);
      }
      await db
        .updateTable("audiobook_desired_assignments")
        .set({ audio_target: null, revision: 2147483647 })
        .execute();
      await expect(update({ ...defaults, rootFolderId: rootId })).rejects.toThrow(/changed/);
      expect((await rows())[0]!.revision).toBe(2147483647);
    });

    it("bounds corrupt persisted target cells in SQL without interpreting them as explicit defaults", async () => {
      await update();
      if (dialect.name === "postgres") {
        const rollback = new Error("rollback corrupt fixture only");
        await expect(
          db.transaction().execute(async (trx) => {
            // PostgreSQL has no ignore_check_constraints pragma. Drop only the fixture CHECK in a
            // transaction, exercise the bounded reader, then roll back both DDL and corrupt data.
            await sql`alter table audiobook_desired_assignments drop constraint audiobook_desired_target_bytes`.execute(
              trx
            );
            await trx
              .updateTable("audiobook_desired_assignments")
              .set({ audio_target: "x".repeat(10000) })
              .execute();
            await expect(read(trx, editionId)).rejects.toThrow(/changed/);
            throw rollback;
          })
        ).rejects.toBe(rollback);
        expect((await read(db, editionId)).assignment.audioTarget).toBeNull();
        const check = await sql<{ count: string }>`select count(*)::text as count from pg_constraint
      where conrelid = 'audiobook_desired_assignments'::regclass
      and conname = 'audiobook_desired_target_bytes' and contype = 'c'`.execute(db);
        expect(check.rows[0]?.count).toBe("1");
        await expect(
          db
            .updateTable("audiobook_desired_assignments")
            .set({ audio_target: "x".repeat(10000) })
            .execute()
        ).rejects.toMatchObject({ code: "23514" });
        return;
      }
      await sql`pragma ignore_check_constraints = on`.execute(db);
      await db
        .updateTable("audiobook_desired_assignments")
        .set({ audio_target: "x".repeat(10000) })
        .execute();
      await sql`pragma ignore_check_constraints = off`.execute(db);
      await expect(read(db, editionId)).rejects.toThrow(/changed/);
    });

    it("preserves populated acquired/generated recipes, parts, provenance and raw fulfillment rows", async () => {
      const repo = new AudiobookRepository(db);
      const stamp = "2026-01-01T00:00:00.000Z";
      await db
        .insertInto("grabs")
        .values({
          id: randomUUID(),
          resource_ref: `audiobook-edition:${editionId}`,
          release_title: "Unresolved dispatch",
          status: "reconciliation_required",
          grabbed_at: stamp,
          correlation_id: randomUUID(),
          completed_at: null,
          import_plan_id: null,
          indexer_id: null,
          download_client_id: null,
          external_client_job_id: null,
          stall_strikes: null,
          last_progress: null,
          last_progress_at: null,
          failure_reason: "unknown outcome",
          output_path: null,
          representation_slot: null,
          representation_slot_id: null,
          representation_slot_key: null,
          idempotency_key: null,
        })
        .execute();
      for (const source of ["acquired", "generated"] as const) {
        const rep = await repo.createRepresentation({
          editionIdentityId: editionId,
          source,
          kind: "single-file",
          provenance: { original: source, recipe: "immutable" },
        });
        const planId = randomUUID();
        await db
          .insertInto("import_plans")
          .values({
            id: planId,
            status: "completed",
            plan: JSON.stringify({ original: source }),
            correlation_id: randomUUID(),
            created_at: stamp,
            updated_at: stamp,
            completed_at: stamp,
            error: null,
            op_count: 0,
          })
          .execute();
        await db
          .insertInto("audiobook_import_fulfillments")
          .values({
            plan_id: planId,
            edition_identity_id: editionId,
            payload: JSON.stringify({
              source,
              binding: await audiobookImportBinding(db, editionId, 2),
            }),
            status: "completed",
            representation_id: rep,
            created_at: stamp,
            completed_at: stamp,
          })
          .execute();
        await repo.addPart({ representationId: rep, part: 1, status: "present", title: source });
      }
      const snapshot = async () => ({
        editions: await db.selectFrom("audiobook_editions").selectAll().execute(),
        reps: await db.selectFrom("audiobook_representations").selectAll().orderBy("id").execute(),
        parts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
        plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
        fulfillment: await db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .orderBy("plan_id")
          .execute(),
        grabs: await db.selectFrom("grabs").selectAll().orderBy("id").execute(),
        legacy: await audiobookImportBinding(db, editionId, 1),
        material: await audiobookImportBinding(db, editionId, 2),
        generation: await readGenerationAuthority(db, editionId),
      });
      const before = await snapshot();
      await update({
        qualityProfileId: profileId,
        rootFolderId: rootId,
        audioTarget: { version: 1, tier: "lossless", codec: "flac" },
      });
      expect(await snapshot()).toEqual(before);
    });

    if (dialect.name === "postgres") {
      it.each(["insert", "update"] as const)(
        "fences two independent PostgreSQL %s writers, then rejects stale retry and permits fresh CAS",
        async (kind) => {
          if (kind === "update") await update();
          const before = await read(db, editionId);
          await db.connection().execute(async (firstConnection) => {
            await db.connection().execute(async (secondConnection) => {
              const firstPid = (
                await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(firstConnection)
              ).rows[0]!.pid;
              const secondPid = (
                await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(secondConnection)
              ).rows[0]!.pid;
              expect(secondPid).not.toBe(firstPid);
              let entered!: () => void, release!: () => void;
              const holding = new Promise<void>((resolve) => {
                entered = resolve;
              });
              const gate = new Promise<void>((resolve) => {
                release = resolve;
              });
              let grants = 0;
              const request = {
                expectedRevision: before.revision,
                assignment: { ...defaults, rootFolderId: rootId },
              };
              const first = save(firstConnection, editionId, request, async () => {
                if (++grants === 1) {
                  entered();
                  await gate;
                }
              });
              const firstResult = first.then(
                (value) => ({ value }),
                (error) => ({ error })
              );
              let secondResult: Promise<{ value: unknown } | { error: unknown }> | undefined;
              try {
                await Promise.race([
                  holding,
                  first.then(() => {
                    throw new Error("writer never held admission");
                  }),
                ]);
                secondResult = save(
                  secondConnection,
                  editionId,
                  {
                    expectedRevision: before.revision,
                    assignment: { ...defaults, qualityProfileId: profileId },
                  },
                  permit
                ).then(
                  (value) => ({ value }),
                  (error) => ({ error })
                );
                const deadline = Date.now() + 5000;
                let blocked = false;
                while (Date.now() < deadline) {
                  const witness = await sql<{
                    blocked: boolean;
                  }>`select ${firstPid} = any(pg_blocking_pids(${secondPid})) as blocked`.execute(
                    db
                  );
                  if (witness.rows[0]?.blocked) {
                    blocked = true;
                    break;
                  }
                  await new Promise((resolve) => setTimeout(resolve, 10));
                }
                expect(
                  blocked,
                  "second independent backend must wait on the first writer's actual SQL lock"
                ).toBe(true);
              } finally {
                release();
                await firstResult;
                await secondResult;
              }
              expect(await firstResult).toMatchObject({ value: { sequence: before.sequence + 1 } });
              expect(await secondResult).toMatchObject({ error: { code: "40001" } });
              const retained = await rows();
              await expect(
                save(
                  secondConnection,
                  editionId,
                  { expectedRevision: before.revision, assignment: defaults },
                  permit
                )
              ).rejects.toThrow(/changed/);
              expect(await rows()).toEqual(retained);
              const fresh = await read(secondConnection, editionId);
              const saved = await save(
                secondConnection,
                editionId,
                {
                  expectedRevision: fresh.revision,
                  assignment: { ...defaults, qualityProfileId: profileId },
                },
                permit
              );
              expect(saved.sequence).toBe(before.sequence + 2);
              expect(await rows()).toHaveLength(1);
            });
          });
        },
        30000
      );
    }
  });
}
