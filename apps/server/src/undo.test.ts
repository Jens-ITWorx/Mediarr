import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { OperatorUndoService } from "./services/undo.js";

for (const dialect of await testDialects()) {
  describe(`OperatorUndoService [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    const restored: string[] = [];

    beforeEach(async () => {
      ctx = await dialect.create();
      restored.length = 0;
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key: "runtime.mode", value: "normal", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: "normal", updated_at: nowIso() }))
        .execute();
    });

    afterEach(async () => ctx.cleanup());

    it("tracks runtime-mode changes atomically, avoids no-op noise, and makes undo itself auditable/reversible", async () => {
      const service = new OperatorUndoService(ctx.handle.db, async (id) => {
        restored.push(id);
      });
      const change = await service.setRuntimeMode("safe", "operator");
      expect(change.changed).toBe(true);
      expect(change.before).toBe("normal");
      expect(change.after).toBe("safe");
      expect(change.version).toBe(1);
      expect((await service.setRuntimeMode("safe", "operator")).changed).toBe(false);
      expect(await ctx.handle.db.selectFrom("config_changes").selectAll().execute()).toHaveLength(1);

      const listed = await service.list();
      const item = listed.find((candidate) => candidate.id === change.changeId)!;
      expect(item).toMatchObject({ kind: "config-change", reversible: true, state: "applied" });

      const [result] = await service.undo(
        [{ kind: "config-change", id: change.changeId! }],
        "operator"
      );
      expect(result).toMatchObject({ ok: true, version: 2 });
      expect(
        (
          await ctx.handle.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.mode")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("normal");

      const history = await ctx.handle.db
        .selectFrom("config_changes")
        .selectAll()
        .orderBy("config_version")
        .execute();
      expect(history).toHaveLength(2);
      expect(history[0]!.status).toBe("rolled-back");
      expect(history[1]!.status).toBe("applied");
      expect(JSON.parse(history[1]!.before)).toEqual({ mode: "safe" });
      expect(JSON.parse(history[1]!.after)).toEqual({ mode: "normal" });
      expect(JSON.parse(history[1]!.rollback!)).toEqual({
        kind: "runtime-mode",
        mode: "safe",
        expectedMode: "normal",
      });
      expect((await service.list()).find((candidate) => candidate.id === history[1]!.id)?.reversible).toBe(true);
    });

    it("refuses stale/older config transitions and never executes arbitrary rollback JSON", async () => {
      const service = new OperatorUndoService(ctx.handle.db, async () => undefined);
      const first = await service.setRuntimeMode("safe", "operator");
      const second = await service.setRuntimeMode("paused", "operator");
      const [oldResult] = await service.undo([
        { kind: "config-change", id: first.changeId! },
      ]);
      expect(oldResult!.ok).toBe(false);
      expect(oldResult!.message).toMatch(/newer runtime-mode change/i);

      const now = nowIso();
      const arbitraryId = randomUUID();
      await ctx.handle.db
        .insertInto("config_changes")
        .values({
          id: arbitraryId,
          area: "naming",
          actor: "operator",
          before: JSON.stringify({ template: "old" }),
          after: JSON.stringify({ template: "new" }),
          reason: "fixture",
          config_version: (second.version ?? 2) + 1,
          rollback: JSON.stringify({ command: "arbitrary-metadata-is-not-code" }),
          status: "applied",
          created_at: now,
          applied_at: now,
        })
        .execute();
      const unsupported = (await service.list()).find((item) => item.id === arbitraryId)!;
      expect(unsupported.reversible).toBe(false);
      expect(unsupported.reason).toMatch(/owning workflow/i);
      const [unsupportedResult] = await service.undo([
        { kind: "config-change", id: arbitraryId },
      ]);
      expect(unsupportedResult!.ok).toBe(false);
      expect(unsupportedResult!.message).toMatch(/arbitrary rollback metadata is never executed/i);
    });

    it("combines recycle recovery with config history and reports per-item bulk outcomes", async () => {
      const recycleId = randomUUID();
      const now = nowIso();
      await ctx.handle.db
        .insertInto("recycle_items")
        .values({
          id: recycleId,
          original_path: "/media/movies/A/A.mkv",
          recycle_path: "/data/recycle/A.mkv",
          size_bytes: 5,
          reason: "operator delete",
          deleted_at: now,
          retention_until: new Date(Date.now() + 86_400_000).toISOString(),
          restored_at: null,
          purged_at: null,
        })
        .execute();
      const service = new OperatorUndoService(ctx.handle.db, async (id) => {
        restored.push(id);
        await ctx.handle.db
          .updateTable("recycle_items")
          .set({ restored_at: nowIso() })
          .where("id", "=", id)
          .execute();
      });
      const mode = await service.setRuntimeMode("safe", "operator");
      const list = await service.list();
      expect(list.some((item) => item.id === recycleId && item.reversible)).toBe(true);
      expect(list.some((item) => item.id === mode.changeId && item.reversible)).toBe(true);

      const results = await service.undo([
        { kind: "config-change", id: mode.changeId! },
        { kind: "recycle-item", id: recycleId },
        { kind: "recycle-item", id: "missing" },
      ]);
      expect(results.map((r) => r.ok)).toEqual([true, true, false]);
      expect(restored).toEqual([recycleId]);
      expect(
        (await service.list()).find((item) => item.id === recycleId)?.reversible
      ).toBe(false);
    });
  });
}
