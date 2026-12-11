import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  DesiredStateManager,
  DesiredStatePinChangedError,
  type DesiredCustomFormat,
} from "@mediarr/release-engine";

const FORMAT_A: DesiredCustomFormat = {
  name: "Atomic A",
  spec: { conditions: [{ type: "title", patterns: ["A"], negate: false }] },
  trashId: "atomic-a",
};
const FORMAT_B: DesiredCustomFormat = {
  name: "Atomic B",
  spec: { conditions: [{ type: "title", patterns: ["B"], negate: false }] },
  trashId: "atomic-b",
};

async function createPinnedSource(manager: DesiredStateManager): Promise<string> {
  return manager.createSource({ name: "Atomic source", pinnedRevision: "r1" });
}

for (const dialect of await testDialects()) {
  describe(`Desired-state pin CAS [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let manager: DesiredStateManager;

    beforeEach(async () => {
      ctx = await dialect.create();
      manager = new DesiredStateManager(ctx.handle.db);
    });

    afterEach(async () => {
      await ctx.cleanup();
    });

    it("rolls back every write when the source pin changes inside the apply window", async () => {
      const sourceId = await createPinnedSource(manager);

      if (dialect.name === "sqlite") {
        await sql
          .raw(
            `
            create trigger desired_state_move_pin
            after insert on custom_formats
            begin
              update policy_sources set pinned_revision = 'r2';
            end
          `
          )
          .execute(ctx.handle.db);
      } else {
        await sql
          .raw(
            `
            create function desired_state_move_pin() returns trigger as $$
            begin
              update policy_sources set pinned_revision = 'r2';
              return new;
            end;
            $$ language plpgsql
          `
          )
          .execute(ctx.handle.db);
        await sql
          .raw(
            `
            create trigger desired_state_move_pin
            after insert on custom_formats
            for each row execute function desired_state_move_pin()
          `
          )
          .execute(ctx.handle.db);
      }

      await expect(manager.applySync(sourceId, [FORMAT_A], "r1")).rejects.toBeInstanceOf(
        DesiredStatePinChangedError
      );

      const [formats, managed, source] = await Promise.all([
        ctx.handle.db.selectFrom("custom_formats").select("id").execute(),
        ctx.handle.db.selectFrom("managed_items").select("id").execute(),
        ctx.handle.db
          .selectFrom("policy_sources")
          .select(["pinned_revision", "last_synced_revision", "last_synced_at"])
          .where("id", "=", sourceId)
          .executeTakeFirstOrThrow(),
      ]);
      expect(formats).toEqual([]);
      expect(managed).toEqual([]);
      // The trigger participates in the failed transaction, so even its simulated concurrent pin
      // move is rolled back. Most importantly, applied state never claims a stale revision.
      expect(source).toMatchObject({
        pinned_revision: "r1",
        last_synced_revision: null,
        last_synced_at: null,
      });
    });

    it("serializes concurrent documents for the same source and pin", async () => {
      const sourceId = await createPinnedSource(manager);

      await Promise.all([
        manager.applySync(sourceId, [FORMAT_A], "r1"),
        manager.applySync(sourceId, [FORMAT_B], "r1"),
      ]);

      const [managed, source] = await Promise.all([
        ctx.handle.db
          .selectFrom("managed_items")
          .select(["name", "deprecated_at", "revision"])
          .where("source_id", "=", sourceId)
          .orderBy("name")
          .execute(),
        ctx.handle.db
          .selectFrom("policy_sources")
          .select(["pinned_revision", "last_synced_revision"])
          .where("id", "=", sourceId)
          .executeTakeFirstOrThrow(),
      ]);

      // Either document may acquire the lock first. The second one must observe the first and
      // deprecate its now-absent item, which is the result of one valid serial order. If both
      // previews ran concurrently, both rows would incorrectly remain active.
      expect(managed).toHaveLength(2);
      expect(managed.filter((item) => item.deprecated_at === null)).toHaveLength(1);
      expect(managed.filter((item) => item.deprecated_at !== null)).toHaveLength(1);
      expect(managed.every((item) => item.revision === "r1")).toBe(true);
      expect(source).toEqual({ pinned_revision: "r1", last_synced_revision: "r1" });
    });
  });
}

describe("Desired-state atomic apply [sqlite]", () => {
  let ctx: TestDbContext;
  let manager: DesiredStateManager;

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    manager = new DesiredStateManager(ctx.handle.db);
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("does not leave earlier formats behind when a later managed write fails", async () => {
    const sourceId = await createPinnedSource(manager);
    await sql
      .raw(
        `
        create trigger desired_state_fail_second_managed
        before insert on managed_items
        when new.name = 'Atomic B'
        begin
          select raise(abort, 'forced managed write failure');
        end
      `
      )
      .execute(ctx.handle.db);

    await expect(manager.applySync(sourceId, [FORMAT_A, FORMAT_B], "r1")).rejects.toThrow(
      /forced managed write failure/i
    );

    const [formats, managed, source] = await Promise.all([
      ctx.handle.db.selectFrom("custom_formats").select("id").execute(),
      ctx.handle.db.selectFrom("managed_items").select("id").execute(),
      ctx.handle.db
        .selectFrom("policy_sources")
        .select(["last_synced_revision", "last_synced_at"])
        .where("id", "=", sourceId)
        .executeTakeFirstOrThrow(),
    ]);
    expect(formats).toEqual([]);
    expect(managed).toEqual([]);
    expect(source).toMatchObject({ last_synced_revision: null, last_synced_at: null });
  });
});
