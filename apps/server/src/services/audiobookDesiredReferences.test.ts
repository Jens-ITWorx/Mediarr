import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  AudiobookRepository,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import { RootFolderRepository, RepresentationAssignmentError } from "@mediarr/domain";
import { readProfileReferences } from "./profileReferences.js";

describe.each(await testDialects())("desired Audio references ($name)", ({ create, name }) => {
  let ctx: TestDbContext, db: Db, edition: string, profile: string, root: string;
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    const audio = new AudiobookRepository(db);
    const author = await audio.findOrCreateAuthor({ name: "Desired reference author" });
    const work = await audio.findOrCreateWork(author, { title: "Desired reference work" });
    edition = await audio.createEdition({ workIdentityId: work });
    profile = randomUUID();
    await db
      .insertInto("quality_profiles")
      .values({
        id: profile,
        name: "Desired profile",
        items: "[]",
        cutoff: "SD",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    root = await new RootFolderRepository(db).create({
      domain: "audiobook",
      path: "/synthetic/desired-audio",
      label: "Desired Audio",
    });
  });
  afterEach(async () => ctx.cleanup());
  async function assign(
    qualityProfileId: string | null = profile,
    rootFolderId: string | null = root
  ) {
    const before = await readAudiobookDesiredAssignment(db, edition);
    return saveAudiobookDesiredAssignment(
      db,
      edition,
      {
        expectedRevision: before.revision,
        assignment: { qualityProfileId, rootFolderId, audioTarget: null },
      },
      async () => {}
    );
  }
  it("counts desired profile references separately without rewriting material assignment", async () => {
    await assign();
    const references = await readProfileReferences(db, profile);
    expect(references.counts.audiobook_desired_assignments).toBe(1);
    expect(references.counts.audiobook_editions).toBe(0);
    expect(references.deletionAvailable).toBe(false);
    expect(
      (
        await db
          .selectFrom("audiobook_editions")
          .select("quality_profile_id")
          .where("identity_id", "=", edition)
          .executeTakeFirstOrThrow()
      ).quality_profile_id
    ).toBeNull();
  });
  it("does not infer an explicit profile reference from a stored default", async () => {
    await assign(null);
    expect((await readProfileReferences(db, profile)).counts.audiobook_desired_assignments).toBe(0);
  });
  it("refuses removal with a domain error and preserves the exact desired state", async () => {
    await assign();
    const before = await db.selectFrom("audiobook_desired_assignments").selectAll().execute();
    await expect(new RootFolderRepository(db).remove(root)).rejects.toBeInstanceOf(
      RepresentationAssignmentError
    );
    expect(await new RootFolderRepository(db).get(root)).toBeDefined();
    expect(await db.selectFrom("audiobook_desired_assignments").selectAll().execute()).toEqual(
      before
    );
  });
  it("still permits removal of an unreferenced root after an explicit default-root choice", async () => {
    await assign(profile, null);
    await new RootFolderRepository(db).remove(root);
    expect(await new RootFolderRepository(db).get(root)).toBeUndefined();
    expect((await readAudiobookDesiredAssignment(db, edition)).assignment.rootFolderId).toBeNull();
  });

  if (name === "postgres")
    it("returns a recoverable conflict when an independent desired writer commits after the root check", async () => {
      // Pause the DELETE before its row locks, after the repository's reference checks.
      await sql`create function hold_desired_root_delete() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(770106); return null; end $$`.execute(db);
      await sql`create trigger hold_desired_root_delete before delete on root_folders
      for each statement execute function hold_desired_root_delete()`.execute(db);
      await db.connection().execute(async (locker) => {
        const lockerPid = (
          await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(locker)
        ).rows[0]!.pid;
        await sql`select pg_advisory_lock(770106)`.execute(locker);
        await db.connection().execute(async (remover) => {
          const removerPid = (
            await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(remover)
          ).rows[0]!.pid;
          expect(removerPid).not.toBe(lockerPid);
          const removing = new RootFolderRepository(remover).remove(root).then(
            () => ({ error: null }),
            (error) => ({ error })
          );
          try {
            let blocked = false;
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
              const witness = await sql<{
                blocked: boolean;
              }>`select ${lockerPid} = any(pg_blocking_pids(${removerPid})) as blocked`.execute(db);
              if (witness.rows[0]?.blocked) {
                blocked = true;
                break;
              }
              await new Promise((done) => setTimeout(done, 10));
            }
            expect(blocked, "actual DELETE must reach the post-check advisory witness").toBe(true);
            await assign();
          } finally {
            await sql`select pg_advisory_unlock(770106)`.execute(locker);
            await removing;
          }
          const result = await removing;
          expect(result.error).toBeInstanceOf(RepresentationAssignmentError);
          expect(result.error).toMatchObject({ statusCode: 409 });
        });
      });
      expect(await new RootFolderRepository(db).get(root)).toBeDefined();
      expect((await readAudiobookDesiredAssignment(db, edition)).assignment.rootFolderId).toBe(
        root
      );
    }, 30000);
});
