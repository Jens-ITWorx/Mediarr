import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sql } from "./index.js";
import { testDialects } from "./testing.js";
import { Migrator, migrations } from "./migrate.js";

describe.each(await testDialects())("durable staged derivations [$name]", ({ create }) => {
  async function fixture() {
    const context = await create();
    const db = context.handle.db;
    const stamp = new Date().toISOString();
    const source = randomUUID(),
      derived = randomUUID(),
      plan = randomUUID();
    for (const id of [source, derived]) {
      await db
        .insertInto("file_assets")
        .values({
          id,
          path: `/synthetic/${id}.flac`,
          size_bytes: 4096,
          mtime: null,
          media_info: null,
          discovered_at: stamp,
          verified_at: null,
          missing_since: null,
          created_at: stamp,
          updated_at: stamp,
          device_id: "1",
          inode: id,
          link_count: 1,
          quick_hash: null,
          import_quality: null,
          import_revision: null,
          post_processing_until: null,
        })
        .execute();
    }
    await db
      .insertInto("import_plans")
      .values({
        id: plan,
        correlation_id: plan,
        plan: '{"immutable":"original copy"}',
        status: "planned",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    let insertCount = 0;
    const insert = async (
      overrides: {
        id?: string;
        source?: string;
        active?: string | null;
        derived?: string | null;
        phase?: string;
        request?: string;
        stage?: string;
      } = {}
    ) => {
      const id = overrides.id ?? randomUUID();
      const copyPlan = insertCount++ === 0 ? plan : randomUUID();
      if (copyPlan !== plan) {
        await db
          .insertInto("import_plans")
          .values({
            id: copyPlan,
            correlation_id: copyPlan,
            plan: '{"immutable":"later copy"}',
            status: "planned",
            op_count: 0,
            error: null,
            created_at: stamp,
            updated_at: stamp,
            completed_at: null,
          })
          .execute();
      }
      await sql`insert into staged_derivations
        (id, kind, resource_ref, request_key, source_file_asset_id,
         active_source_file_asset_id, derived_file_asset_id, copy_plan_id, stage_path,
         target_path, intent, phase, revision, created_at, updated_at)
        values (${id}, 'flac_title', 'music:synthetic', ${overrides.request ?? id},
          ${overrides.source ?? source}, ${overrides.active === undefined ? source : overrides.active},
          ${overrides.derived ?? null}, ${copyPlan}, ${overrides.stage ?? `/synthetic/stage/${id}.flac`},
          '/synthetic/corrected.flac', '{"immutable":"review"}', ${overrides.phase ?? "planned"}, 0, ${stamp}, ${stamp})`.execute(
        db
      );
      return id;
    };
    return { ...context, db, source, derived, plan, insert };
  }

  it("rejects an omitted primary key without locking the active source claim", async () => {
    const f = await fixture();
    try {
      const stamp = new Date().toISOString();
      await expect(
        sql`insert into staged_derivations
        (kind, resource_ref, request_key, source_file_asset_id, active_source_file_asset_id,
         copy_plan_id, stage_path, target_path, intent, phase, created_at, updated_at)
        values ('flac_title', 'music:synthetic', ${randomUUID()}, ${f.source}, ${f.source},
          ${f.plan}, '/synthetic/stage/null-id.flac', '/synthetic/corrected.flac', '{}',
          'planned', ${stamp}, ${stamp})`.execute(f.db)
      ).rejects.toThrow();
      await f.insert();
    } finally {
      await f.cleanup();
    }
  });

  it("preserves populated pre-retirement ownership and immutable history through 0093 down/up", async () => {
    const f = await fixture();
    try {
      const id = await f.insert();
      const before = await f.db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const original = await f.db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", f.source)
        .executeTakeFirstOrThrow();
      const history = await f.db
        .selectFrom("import_plans")
        .selectAll()
        .where("id", "=", f.plan)
        .executeTakeFirstOrThrow();
      const migrator = new Migrator({
        db: f.db,
        provider: { getMigrations: async () => migrations },
      });
      const down = await migrator.migrateTo("0092_staged_derivations");
      expect(down.error).toBeUndefined();
      const up = await migrator.migrateToLatest();
      expect(up.error).toBeUndefined();
      expect(
        await f.db
          .selectFrom("staged_derivations")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
      expect(
        await f.db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", f.source)
          .executeTakeFirstOrThrow()
      ).toEqual(original);
      expect(
        await f.db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", f.plan)
          .executeTakeFirstOrThrow()
      ).toEqual(history);
      expect(
        await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()
      ).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  it("refuses downgrade before discarding retired ownership evidence", async () => {
    const f = await fixture();
    try {
      const id = await f.insert({ phase: "cancelled", active: null });
      await f.db
        .updateTable("staged_derivations")
        .set({ retirement_evidence: '{"version":1,"fixture":"retained retirement"}' })
        .where("id", "=", id)
        .execute();
      await f.db
        .insertInto("staged_derivation_artifact_holds")
        .values({
          derivation_id: id,
          role: "stage",
          path: "/synthetic/private.flac",
          normalized_path: "/synthetic/private.flac",
          device_id: "1",
          inode: "20",
        })
        .execute();
      const before = await f.db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const migrator = new Migrator({
        db: f.db,
        provider: { getMigrations: async () => migrations },
      });
      const result = await migrator.migrateTo("0092_staged_derivations");
      expect(result.error).toBeInstanceOf(Error);
      expect((result.error as Error).message).toMatch(/pre-retirement backup/);
      expect(
        await f.db
          .selectFrom("staged_derivations")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
      expect(
        await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()
      ).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  });

  it("rejects clearing a persisted primary key", async () => {
    const f = await fixture();
    try {
      const id = await f.insert();
      await expect(
        sql`update staged_derivations set id = null where id = ${id}`.execute(f.db)
      ).rejects.toThrow();
      expect(
        (await f.db.selectFrom("staged_derivations").select("id").execute()).map((row) => row.id)
      ).toEqual([id]);
    } finally {
      await f.cleanup();
    }
  });

  it("preserves populated source assets, original imports and rename histories through upgrade/down/up", async () => {
    const f = await fixture();
    const migrator = new Migrator({
      db: f.db,
      provider: { getMigrations: async () => migrations },
    });
    const migrate = async (name: string) => {
      const result = await migrator.migrateTo(name);
      if (result.error) throw result.error;
    };
    try {
      await migrate("0091_music_receipt_chain_indexes");
      const stamp = new Date().toISOString();
      const receipt = {
        deviceId: "1",
        inode: "42",
        type: "file",
        sizeBytes: 4096,
        sha256: "a".repeat(64),
        linkCount: 1,
      };
      const paths = [
        "/synthetic/Original.flac",
        "/synthetic/First rename.flac",
        "/synthetic/Second rename.flac",
      ];
      await f.db
        .updateTable("file_assets")
        .set({ path: paths[2]!, inode: receipt.inode })
        .where("id", "=", f.source)
        .execute();
      await f.db
        .updateTable("import_plans")
        .set({
          status: "completed",
          completed_at: stamp,
          op_count: 1,
          plan: JSON.stringify({
            immutable: "original import",
            targetPath: paths[0],
            source: f.source,
            receipt,
          }),
        })
        .where("id", "=", f.plan)
        .execute();
      await f.db
        .insertInto("file_operations")
        .values({
          id: randomUUID(),
          plan_id: f.plan,
          step_index: 0,
          kind: "place",
          source_path: "/synthetic/download/original.flac",
          target_path: paths[0]!,
          expected: JSON.stringify({
            immutable: "original import receipt",
            targetReceipt: receipt,
          }),
          state: "done",
          attempt: 1,
          started_at: stamp,
          finished_at: stamp,
          error: null,
        })
        .execute();
      await f.db
        .insertInto("music_import_fulfillments")
        .values({
          plan_id: f.plan,
          transfer_id: randomUUID(),
          edition_id: randomUUID(),
          track_id: randomUUID(),
          payload: JSON.stringify({
            immutable: "original fulfillment",
            targetPath: paths[0],
            receipt,
          }),
          status: "completed",
          file_asset_id: f.source,
          created_at: stamp,
          completed_at: stamp,
        })
        .execute();
      for (let index = 1; index < paths.length; index++) {
        const planId = randomUUID();
        const payload = JSON.stringify({
          immutable: "reviewed rename",
          sourcePath: paths[index - 1],
          targetPath: paths[index],
          receipt,
          originalPlanId: f.plan,
        });
        await f.db
          .insertInto("import_plans")
          .values({
            id: planId,
            correlation_id: planId,
            plan: payload,
            status: "completed",
            op_count: 1,
            error: null,
            created_at: stamp,
            updated_at: stamp,
            completed_at: stamp,
          })
          .execute();
        await f.db
          .insertInto("file_operations")
          .values({
            id: randomUUID(),
            plan_id: planId,
            step_index: 0,
            kind: "place",
            source_path: paths[index - 1]!,
            target_path: paths[index]!,
            expected: JSON.stringify({ immutable: "rename receipt", targetReceipt: receipt }),
            state: "done",
            attempt: 1,
            started_at: stamp,
            finished_at: stamp,
            error: null,
          })
          .execute();
        await f.db
          .insertInto("rename_operations")
          .values({
            plan_id: planId,
            resource_ref: "music:synthetic",
            file_asset_id: f.source,
            active_file_asset_id: null,
            payload,
            status: "completed",
            error: null,
            actor_id: null,
            created_at: stamp,
            updated_at: stamp,
          })
          .execute();
      }
      const history = async () => ({
        assets: await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        plans: await f.db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
        operations: await f.db
          .selectFrom("file_operations")
          .selectAll()
          .orderBy("plan_id")
          .orderBy("step_index")
          .execute(),
        imports: await f.db
          .selectFrom("music_import_fulfillments")
          .selectAll()
          .orderBy("plan_id")
          .execute(),
        renames: await f.db
          .selectFrom("rename_operations")
          .selectAll()
          .orderBy("plan_id")
          .execute(),
      });
      const before = await history();
      for (let cycle = 0; cycle < 2; cycle++) {
        await migrate("0092_staged_derivations");
        expect(await history()).toEqual(before);
        expect(
          await f.db
            .selectFrom("staged_derivations")
            .select(["id", "target_path", "placement_plan"])
            .execute()
        ).toEqual([]);
        if (cycle === 0) {
          await migrate("0091_music_receipt_chain_indexes");
          expect(await history()).toEqual(before);
        }
      }
    } finally {
      await f.cleanup();
    }
  });

  it("retains target and placement-plan fields and rejects reusing the copy plan for placement", async () => {
    const f = await fixture();
    try {
      const id = await f.insert();
      await expect(
        f.db
          .updateTable("staged_derivations")
          .set({ placement_plan_id: f.plan, placement_plan: "{}" })
          .where("id", "=", id)
          .execute()
      ).rejects.toThrow();
      expect(
        await f.db
          .selectFrom("staged_derivations")
          .select(["target_path", "placement_plan", "placement_plan_id"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).toEqual({
        target_path: "/synthetic/corrected.flac",
        placement_plan: null,
        placement_plan_id: null,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("stores a new derivation without rewriting the source asset or original plan", async () => {
    const f = await fixture();
    try {
      const before = {
        assets: await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        plans: await f.db.selectFrom("import_plans").selectAll().execute(),
      };
      const id = await f.insert();
      const rows = await sql<{
        revision: number;
        intent: string;
        phase: string;
      }>`select revision, intent, phase from staged_derivations where id = ${id}`.execute(f.db);
      expect(rows.rows).toEqual([
        { revision: 0, intent: '{"immutable":"review"}', phase: "planned" },
      ]);
      expect(await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(
        before.assets
      );
      expect(await f.db.selectFrom("import_plans").selectAll().execute()).toEqual(before.plans);
    } finally {
      await f.cleanup();
    }
  });

  it("rejects duplicate active source ownership and never treats the original as a derived asset", async () => {
    const f = await fixture();
    try {
      await f.insert();
      await expect(f.insert()).rejects.toThrow();
      await expect(
        f.insert({ active: null, derived: f.source, phase: "completed" })
      ).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });

  it("retains the active claim during needs-review and rejects orphan active or mismatched lineage", async () => {
    const f = await fixture();
    try {
      await f.insert({ phase: "needs_review" });
      await expect(
        f.db.deleteFrom("file_assets").where("id", "=", f.source).execute()
      ).rejects.toThrow();
      await expect(
        f.db.deleteFrom("import_plans").where("id", "=", f.plan).execute()
      ).rejects.toThrow();
      const unknown = randomUUID();
      await expect(
        f.insert({ source: unknown, active: unknown, phase: "planned" })
      ).rejects.toThrow();
      await expect(f.insert({ active: f.derived })).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });

  it("requires completed lineage, released claims and exact known phases", async () => {
    const f = await fixture();
    try {
      await expect(f.insert({ active: null })).rejects.toThrow();
      await expect(f.insert({ active: null, phase: "completed" })).rejects.toThrow();
      await expect(
        f.insert({ active: null, derived: f.derived, phase: "made_up" })
      ).rejects.toThrow();
      await expect(f.insert({ derived: f.derived, phase: "completed" })).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });
  it("keeps immutable completed lineage after normal file inventory removal", async () => {
    const f = await fixture();
    try {
      const id = await f.insert({ active: null, phase: "completed", derived: f.derived });
      const before = await f.db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      await f.db.deleteFrom("file_assets").where("id", "in", [f.source, f.derived]).execute();
      expect(
        await f.db
          .selectFrom("staged_derivations")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
      expect(
        await f.db.selectFrom("import_plans").select("id").where("id", "=", f.plan).execute()
      ).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  });

  it("permits a later distinct derivation only after the previous source claim is released", async () => {
    const f = await fixture();
    try {
      await f.insert({ active: null, phase: "completed", derived: f.derived });
      await f.insert();
      const rows = await sql<{
        count: number;
      }>`select count(*) as count from staged_derivations`.execute(f.db);
      expect(Number(rows.rows[0]!.count)).toBe(2);
      await expect(
        f.insert({ active: null, phase: "completed", derived: f.derived })
      ).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });
});
