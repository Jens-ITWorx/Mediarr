import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDb, nowIso, sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import {
  assertMusicImportExecution,
  claimMusicImportExecution,
  releaseUntouchedMusicImportExecution,
  type MusicImportExecutionOwner,
} from "./execution-claim.js";
import { MusicFulfillmentConflict } from "./journal.js";

describe.each(await testDialects())("Music execution claims [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let planId: string;
  let editionId: string;
  let owner: MusicImportExecutionOwner;
  const guard = async (trx: Db) => {
    expect(trx.isTransaction).toBe(true);
  };
  beforeEach(async () => {
    ctx = await create();
    const db = ctx.handle.db;
    const repo = new MusicRepository(db);
    const artist = await repo.createArtist({ name: "Claim fixture" });
    ({ editionId } = await repo.addAlbum(artist, {
      title: "Claim fixture",
      tracks: [{ disc: 1, track: 1, title: "Track" }],
    }));
    const track = await db
      .selectFrom("tracks")
      .select("id")
      .where("album_edition_id", "=", editionId)
      .executeTakeFirstOrThrow();
    planId = randomUUID();
    owner = { token: randomUUID(), ownerId: `job:${randomUUID()}:1`, phase: "physical" };
    const now = nowIso();
    await db
      .insertInto("import_plans")
      .values({
        id: planId,
        status: "planned",
        plan: "{}",
        correlation_id: randomUUID(),
        created_at: now,
        updated_at: now,
        completed_at: null,
        error: null,
        op_count: 1,
      })
      .execute();
    await db
      .insertInto("file_operations")
      .values({
        id: randomUUID(),
        plan_id: planId,
        step_index: 0,
        kind: "place",
        source_path: "/synthetic/source.flac",
        target_path: "/synthetic/target.flac",
        expected: '{"sizeBytes":12}',
        state: "pending",
        attempt: 0,
        started_at: null,
        finished_at: null,
        error: null,
      })
      .execute();
    await db
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: planId,
        transfer_id: randomUUID(),
        edition_id: editionId,
        track_id: track.id,
        payload: "{}",
        status: "pending",
        file_asset_id: null,
        created_at: now,
        completed_at: null,
      })
      .execute();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });
  const intent = (db: Db) =>
    db
      .selectFrom("music_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", planId)
      .executeTakeFirstOrThrow();

  it("leaves legacy null ownership unreadmitted until explicit guarded claim", async () => {
    const db = ctx.handle.db;
    await expect(assertMusicImportExecution(db, planId, owner)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
    expect((await intent(db)).execution_token).toBeNull();
    await claimMusicImportExecution(db, planId, owner, guard);
    await assertMusicImportExecution(db, planId, owner);
    expect(await intent(db)).toMatchObject({
      execution_token: owner.token,
      execution_owner: owner.ownerId,
      execution_phase: "physical",
    });
    await expect(claimMusicImportExecution(db, planId, owner, guard)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
    await releaseUntouchedMusicImportExecution(db, planId, owner, guard);
    expect(await intent(db)).toMatchObject({
      execution_token: null,
      execution_owner: null,
      execution_phase: null,
    });
    await expect(assertMusicImportExecution(db, planId, owner)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
  });

  it("allows only one competing claimant and never replaces an existing owner", async () => {
    const db = ctx.handle.db;
    const other = { ...owner, token: randomUUID(), ownerId: "other-job" };
    const outcomes = await Promise.allSettled([
      claimMusicImportExecution(db, planId, owner, guard),
      claimMusicImportExecution(db, planId, other, guard),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find(
      (result) => result.status === "rejected"
    ) as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(MusicFulfillmentConflict);
    const winner = (await intent(db)).execution_token === owner.token ? owner : other;
    const loser = winner === owner ? other : owner;
    await assertMusicImportExecution(db, planId, winner);
    await expect(assertMusicImportExecution(db, planId, loser)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
    await expect(
      releaseUntouchedMusicImportExecution(db, planId, loser, guard)
    ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
    await assertMusicImportExecution(db, planId, winner);
  });

  it.each(["planned", "failed", "needs_review"] as const)(
    "admits an untouched %s journal",
    async (status) => {
      const db = ctx.handle.db;
      await db.updateTable("import_plans").set({ status }).execute();
      await claimMusicImportExecution(db, planId, owner, guard);
      await releaseUntouchedMusicImportExecution(db, planId, owner, guard);
    }
  );

  it.each(["executing", "completed", "invalidated"] as const)(
    "rejects journal status %s on claim and release",
    async (status) => {
      const db = ctx.handle.db;
      await claimMusicImportExecution(db, planId, owner, guard);
      await db.updateTable("import_plans").set({ status }).execute();
      await expect(
        releaseUntouchedMusicImportExecution(db, planId, owner, guard)
      ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
      await db
        .updateTable("music_import_fulfillments")
        .set({ execution_token: null, execution_owner: null, execution_phase: null })
        .execute();
      await expect(claimMusicImportExecution(db, planId, owner, guard)).rejects.toBeInstanceOf(
        MusicFulfillmentConflict
      );
    }
  );

  const unsafeSteps = [
    { state: "in_progress" as const },
    { state: "done" as const },
    { state: "failed" as const },
    { state: "needs_review" as const },
    { attempt: 1 },
    { started_at: "2026-01-01T00:00:00Z" },
    { finished_at: "2026-01-01T00:00:00Z" },
    { expected: '{"targetReceipt":null}' },
    { expected: '{"targetReceipt":{"sha256":"abc"}}' },
    { expected: "{" },
    { expected: "null" },
    { expected: "[]" },
    { expected: '"scalar"' },
    { step_index: 1 },
    { error: "ambiguous failure" },
  ];
  it.each(unsafeSteps)(
    "refuses touched or ambiguous step %j for claim/release",
    async (changes) => {
      const db = ctx.handle.db;
      await claimMusicImportExecution(db, planId, owner, guard);
      await db.updateTable("file_operations").set(changes).execute();
      await expect(
        releaseUntouchedMusicImportExecution(db, planId, owner, guard)
      ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
      expect((await intent(db)).execution_token).toBe(owner.token);
      await db
        .updateTable("music_import_fulfillments")
        .set({ execution_token: null, execution_owner: null, execution_phase: null })
        .execute();
      await expect(claimMusicImportExecution(db, planId, owner, guard)).rejects.toBeInstanceOf(
        MusicFulfillmentConflict
      );
    }
  );

  it.each([0, 2, 65])("refuses incomplete or overbound operation count %i", async (op_count) => {
    const db = ctx.handle.db;
    await db.updateTable("import_plans").set({ op_count }).execute();
    await expect(claimMusicImportExecution(db, planId, owner, guard)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
  });

  it("refuses oversized operation evidence without admitting ownership", async () => {
    const db = ctx.handle.db;
    await db
      .updateTable("file_operations")
      .set({ expected: JSON.stringify({ padding: "x".repeat(64_000) }) })
      .execute();
    await expect(claimMusicImportExecution(db, planId, owner, guard)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
    expect((await intent(db)).execution_token).toBeNull();
  });

  it("rejects mismatched fields and malformed owner input", async () => {
    const db = ctx.handle.db;
    await claimMusicImportExecution(db, planId, owner, guard);
    for (const invalid of [
      { ...owner, token: "" },
      { ...owner, ownerId: " " },
      { ...owner, token: "x".repeat(257) },
      { ...owner, ownerId: "bad\nowner" },
      { ...owner, token: randomUUID() },
      { ...owner, ownerId: "other-job" },
      { ...owner, phase: "metadata" as const },
    ]) {
      await expect(assertMusicImportExecution(db, planId, invalid)).rejects.toBeInstanceOf(
        MusicFulfillmentConflict
      );
      await expect(
        releaseUntouchedMusicImportExecution(db, planId, invalid, guard)
      ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
    }
    await releaseUntouchedMusicImportExecution(db, planId, owner, guard);
    await expect(
      claimMusicImportExecution(db, planId, { ...owner, phase: "metadata" }, guard)
    ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
  });

  it("can assert a parent-admitted metadata owner but cannot physically claim or release it", async () => {
    const db = ctx.handle.db;
    const metadata = { ...owner, phase: "metadata" as const };
    await db
      .updateTable("music_import_fulfillments")
      .set({
        execution_token: owner.token,
        execution_owner: owner.ownerId,
        execution_phase: "metadata",
      })
      .execute();
    await assertMusicImportExecution(db, planId, metadata);
    await db.transaction().execute((trx) => assertMusicImportExecution(trx, planId, metadata));
    await expect(
      releaseUntouchedMusicImportExecution(db, planId, metadata, guard)
    ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
  });

  it("rejects completed intent and partially populated legacy ownership", async () => {
    const db = ctx.handle.db;
    await db.updateTable("music_import_fulfillments").set({ execution_owner: "legacy" }).execute();
    await expect(claimMusicImportExecution(db, planId, owner, guard)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
    await db
      .updateTable("music_import_fulfillments")
      .set({ execution_owner: null, status: "completed" })
      .execute();
    await expect(claimMusicImportExecution(db, planId, owner, guard)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
    await expect(assertMusicImportExecution(db, planId, owner)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
  });

  it("rolls back guard writes on failed claim/release and preserves the original token", async () => {
    const db = ctx.handle.db;
    const denied = async (trx: Db) => {
      await trx
        .updateTable("album_editions")
        .set({ name: "must rollback" })
        .where("id", "=", editionId)
        .execute();
      throw new Error("authority revoked");
    };
    const before = await db.selectFrom("album_editions").selectAll().execute();
    await expect(claimMusicImportExecution(db, planId, owner, denied)).rejects.toThrow(
      "authority revoked"
    );
    expect((await intent(db)).execution_token).toBeNull();
    expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(before);
    await claimMusicImportExecution(db, planId, owner, guard);
    await expect(releaseUntouchedMusicImportExecution(db, planId, owner, denied)).rejects.toThrow(
      "authority revoked"
    );
    expect((await intent(db)).execution_token).toBe(owner.token);
    expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(before);
  });

  it("reuses caller transaction and rolls claim plus assertion back with caller", async () => {
    const db = ctx.handle.db;
    await expect(
      db.transaction().execute(async (trx) => {
        await claimMusicImportExecution(trx, planId, owner, async (admitted) => {
          expect(admitted).toBe(trx);
        });
        await assertMusicImportExecution(trx, planId, owner);
        throw new Error("caller rollback");
      })
    ).rejects.toThrow("caller rollback");
    expect((await intent(db)).execution_token).toBeNull();
    await claimMusicImportExecution(db, planId, owner, guard);
    await expect(
      db.transaction().execute(async (trx) => {
        await releaseUntouchedMusicImportExecution(trx, planId, owner, async (admitted) => {
          expect(admitted).toBe(trx);
        });
        throw new Error("caller rollback");
      })
    ).rejects.toThrow("caller rollback");
    await assertMusicImportExecution(db, planId, owner);
  });

  it("validates evidence again after a guard changes it", async () => {
    const db = ctx.handle.db;
    await expect(
      claimMusicImportExecution(db, planId, owner, async (trx) => {
        await trx.updateTable("file_operations").set({ attempt: 1 }).execute();
      })
    ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
    expect((await intent(db)).execution_token).toBeNull();
  });

  it("requires an explicit authority guard and rejects missing intent", async () => {
    const db = ctx.handle.db;
    await expect(
      claimMusicImportExecution(db, planId, owner, undefined as never)
    ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
    await expect(claimMusicImportExecution(db, randomUUID(), owner, guard)).rejects.toBeInstanceOf(
      MusicFulfillmentConflict
    );
    await claimMusicImportExecution(db, planId, owner, guard);
    await expect(
      releaseUntouchedMusicImportExecution(db, planId, owner, undefined as never)
    ).rejects.toBeInstanceOf(MusicFulfillmentConflict);
    await assertMusicImportExecution(db, planId, owner);
  });

  for (const operation of ["claim", "assert", "release"] as const) {
    it.skipIf(name !== "sqlite")(
      `takes SQLite writer before the first caller ${operation} read and retains it`,
      async () => {
        const db = ctx.handle.db;
        if (operation !== "claim") await claimMusicImportExecution(db, planId, owner, guard);
        const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(
          db
        );
        const second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
        try {
          await sql`pragma busy_timeout = 0`.execute(second.db);
          const reads = new Set<object>();
          let attempted = false;
          let contenderError: unknown;
          const observed = db.withPlugin({
            transformQuery({ node, queryId }) {
              if (!attempted && node.kind === "SelectQueryNode") reads.add(queryId);
              return node;
            },
            async transformResult({ result, queryId }) {
              if (!attempted && reads.delete(queryId)) {
                attempted = true;
                try {
                  await second.db
                    .updateTable("album_editions")
                    .set({ name: "contender" })
                    .where("id", "=", editionId)
                    .execute();
                } catch (error) {
                  contenderError = error;
                }
              }
              return result;
            },
          });
          await observed.transaction().execute(async (trx) => {
            if (operation === "claim") await claimMusicImportExecution(trx, planId, owner, guard);
            else if (operation === "release")
              await releaseUntouchedMusicImportExecution(trx, planId, owner, guard);
            else await assertMusicImportExecution(trx, planId, owner);
            await expect(
              second.db
                .updateTable("music_import_fulfillments")
                .set({ execution_owner: "contender" })
                .where("plan_id", "=", planId)
                .execute()
            ).rejects.toMatchObject({ code: "SQLITE_BUSY" });
          });
          expect(attempted).toBe(true);
          expect(contenderError).toMatchObject({ code: "SQLITE_BUSY" });
          await second.db
            .updateTable("album_editions")
            .set({ name: "after commit" })
            .where("id", "=", editionId)
            .execute();
        } finally {
          await second.destroy();
        }
      }
    );
  }

  it.skipIf(name !== "postgres")(
    "retains the intent row lock after assertion until caller commits",
    async () => {
      const db = ctx.handle.db;
      await claimMusicImportExecution(db, planId, owner, guard);
      await db.transaction().execute(async (trx) => {
        await assertMusicImportExecution(trx, planId, owner);
        await expect(
          db.transaction().execute(async (second) => {
            await sql`set local lock_timeout = '100ms'`.execute(second);
            await second
              .updateTable("music_import_fulfillments")
              .set({ execution_owner: "contender" })
              .where("plan_id", "=", planId)
              .execute();
          })
        ).rejects.toMatchObject({ code: "55P03" });
      });
      await db
        .updateTable("music_import_fulfillments")
        .set({ execution_owner: "after-commit" })
        .where("plan_id", "=", planId)
        .execute();
      expect((await intent(db)).execution_owner).toBe("after-commit");
    }
  );

  it.skipIf(name !== "postgres")("rejects repeatable-read caller admission", async () => {
    await expect(
      ctx.handle.db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          await sql`select 1`.execute(trx);
          await claimMusicImportExecution(trx, planId, owner, guard);
        })
    ).rejects.toThrow("READ COMMITTED");
  });
});
