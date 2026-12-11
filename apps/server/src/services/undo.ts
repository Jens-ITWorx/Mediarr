import { randomUUID } from "node:crypto";
import type { Db, RuntimeMode } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

const RUNTIME_MODES: RuntimeMode[] = ["normal", "paused", "maintenance", "safe", "drain"];

export type UndoKind = "config-change" | "recycle-item";

export interface UndoSelection {
  kind: UndoKind;
  id: string;
}

export interface OperatorUndoItem {
  key: string;
  kind: UndoKind;
  id: string;
  title: string;
  detail: string;
  createdAt: string;
  state: string;
  reversible: boolean;
  reason: string;
  version?: number;
}

export interface OperatorUndoResult {
  kind: UndoKind;
  id: string;
  ok: boolean;
  message: string;
  newChangeId?: string;
  version?: number;
}

interface RuntimeModeRollback {
  kind: "runtime-mode";
  mode: RuntimeMode;
  expectedMode: RuntimeMode;
}

interface ParsedRuntimeModeChange {
  before: RuntimeMode;
  after: RuntimeMode;
  rollback: RuntimeModeRollback;
}

/**
 * R1 unified operator undo. This service COMPOSES existing reversible mechanisms rather than
 * inventing a second recovery engine:
 *  - runtime-mode changes are DB-only configuration transitions with a typed rollback recipe;
 *  - recycle items restore through the injected guarded RecycleBin callback.
 *
 * Arbitrary `config_changes.rollback` JSON is NEVER executed. Only the explicit runtime-mode recipe
 * below is understood; every other historical config change remains visible with an explanatory
 * non-reversible state so an operator cannot mistake metadata for executable recovery logic.
 */
export class OperatorUndoService {
  constructor(
    private readonly db: Db,
    private readonly restoreRecycleItem: (id: string) => Promise<void>
  ) {}

  /**
   * Atomically set runtime mode + append the versioned change record. A no-op mode selection creates
   * no history noise. The rollback recipe is deliberately tiny and typed.
   */
  async setRuntimeMode(
    next: RuntimeMode,
    actor: string | null = null
  ): Promise<{
    changed: boolean;
    before: RuntimeMode;
    after: RuntimeMode;
    changeId?: string;
    version?: number;
  }> {
    if (!isRuntimeMode(next)) throw new Error(`unknown runtime mode ${next}`);
    return this.db.transaction().execute(async (trx) => {
      const setting = await trx
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.mode")
        .executeTakeFirst();
      const before = isRuntimeMode(setting?.value) ? setting.value : "normal";
      if (before === next) return { changed: false, before, after: next };

      const last = await trx
        .selectFrom("config_changes")
        .select("config_version")
        .orderBy("config_version", "desc")
        .executeTakeFirst();
      const version = (last?.config_version ?? 0) + 1;
      const id = randomUUID();
      const now = nowIso();

      if (setting) {
        await trx
          .updateTable("app_settings")
          .set({ value: next, updated_at: now })
          .where("key", "=", "runtime.mode")
          .execute();
      } else {
        await trx
          .insertInto("app_settings")
          .values({ key: "runtime.mode", value: next, updated_at: now })
          .execute();
      }

      const rollback: RuntimeModeRollback = {
        kind: "runtime-mode",
        mode: before,
        expectedMode: next,
      };
      await trx
        .insertInto("config_changes")
        .values({
          id,
          area: "runtime-mode",
          actor,
          before: JSON.stringify({ mode: before }),
          after: JSON.stringify({ mode: next }),
          reason: "operator runtime-mode change",
          config_version: version,
          rollback: JSON.stringify(rollback),
          status: "applied",
          created_at: now,
          applied_at: now,
        })
        .execute();

      return { changed: true, before, after: next, changeId: id, version };
    });
  }

  /** Recent operator recovery candidates, newest first. Unsupported history stays visible but inert. */
  async list(limit = 100): Promise<OperatorUndoItem[]> {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const [modeRow, latestAppliedRuntime, changes, recycle] = await Promise.all([
      this.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.mode")
        .executeTakeFirst(),
      this.db
        .selectFrom("config_changes")
        .select(["id", "config_version"])
        .where("area", "=", "runtime-mode")
        .where("status", "=", "applied")
        .orderBy("config_version", "desc")
        .executeTakeFirst(),
      this.db
        .selectFrom("config_changes")
        .selectAll()
        .orderBy("config_version", "desc")
        .limit(Math.min(400, Math.max(100, bounded * 2)))
        .execute(),
      this.db
        .selectFrom("recycle_items")
        .selectAll()
        .orderBy("deleted_at", "desc")
        .limit(Math.min(400, Math.max(100, bounded * 2)))
        .execute(),
    ]);
    const currentMode: RuntimeMode = isRuntimeMode(modeRow?.value) ? modeRow.value : "normal";

    const configItems: OperatorUndoItem[] = changes.map((row) => {
      const parsed = parseRuntimeModeChange(row.area, row.before, row.after, row.rollback);
      if (!parsed) {
        return {
          key: `config-change:${row.id}`,
          kind: "config-change",
          id: row.id,
          title: `${row.area} change · v${row.config_version}`,
          detail: row.reason ?? "Configuration history",
          createdAt: row.created_at,
          state: row.status,
          reversible: false,
          reason:
            row.status !== "applied"
              ? `This change is ${row.status}.`
              : "No executable unified rollback handler exists for this change; use its owning workflow.",
          version: row.config_version,
        };
      }

      const isLatest = latestAppliedRuntime?.id === row.id;
      const currentMatches = currentMode === parsed.after;
      const reversible = row.status === "applied" && isLatest && currentMatches;
      let reason = "Ready to restore the previous runtime mode.";
      if (row.status !== "applied") reason = `This change is ${row.status}.`;
      else if (!isLatest)
        reason = "A newer runtime-mode change exists; undo the newest transition first.";
      else if (!currentMatches)
        reason = `Runtime mode is now ${currentMode}; expected ${parsed.after}. Refusing to overwrite newer state.`;

      return {
        key: `config-change:${row.id}`,
        kind: "config-change",
        id: row.id,
        title: `Runtime mode · ${parsed.before} → ${parsed.after}`,
        detail: `Configuration version ${row.config_version}`,
        createdAt: row.created_at,
        state: row.status,
        reversible,
        reason,
        version: row.config_version,
      };
    });

    const recycleItems: OperatorUndoItem[] = recycle.map((row) => {
      const state = row.purged_at ? "purged" : row.restored_at ? "restored" : "available";
      const reversible = state === "available";
      return {
        key: `recycle-item:${row.id}`,
        kind: "recycle-item",
        id: row.id,
        title: `Restore ${basename(row.original_path)}`,
        detail: `${row.original_path} · ${row.reason}`,
        createdAt: row.deleted_at,
        state,
        reversible,
        reason:
          state === "available"
            ? "Ready to restore if the original path is still free."
            : state === "restored"
              ? "This file was already restored."
              : "This recycle item was permanently purged and cannot be restored.",
      };
    });

    return [...configItems, ...recycleItems]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, bounded);
  }

  /**
   * Bounded heterogeneous bulk undo. Cross-system atomicity would be dishonest (filesystem + DB), so
   * every requested item gets its own explicit result and failures never hide successful siblings.
   */
  async undo(items: UndoSelection[], actor: string | null = null): Promise<OperatorUndoResult[]> {
    if (items.length < 1 || items.length > 50) throw new Error("undo requires between 1 and 50 items");
    const results: OperatorUndoResult[] = [];
    for (const item of items) {
      if (item.kind === "config-change") results.push(await this.#undoConfigChange(item.id, actor));
      else results.push(await this.#undoRecycleItem(item.id));
    }
    return results;
  }

  async #undoConfigChange(id: string, actor: string | null): Promise<OperatorUndoResult> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom("config_changes")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirst();
        if (!row) return fail("config-change", id, "Configuration change not found.");
        if (row.status !== "applied")
          return fail("config-change", id, `Configuration change is ${row.status}; it cannot be undone again.`);

        const parsed = parseRuntimeModeChange(row.area, row.before, row.after, row.rollback);
        if (!parsed)
          return fail(
            "config-change",
            id,
            "No executable unified rollback handler exists for this change; arbitrary rollback metadata is never executed."
          );

        const newer = await trx
          .selectFrom("config_changes")
          .select(["id", "config_version"])
          .where("area", "=", "runtime-mode")
          .where("status", "=", "applied")
          .where("config_version", ">", row.config_version)
          .orderBy("config_version", "desc")
          .executeTakeFirst();
        if (newer)
          return fail(
            "config-change",
            id,
            `A newer runtime-mode change (v${newer.config_version}) exists; undo that transition first.`
          );

        const setting = await trx
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.mode")
          .executeTakeFirst();
        const current: RuntimeMode = isRuntimeMode(setting?.value) ? setting.value : "normal";
        if (current !== parsed.after)
          return fail(
            "config-change",
            id,
            `Runtime mode is ${current}; expected ${parsed.after}. Refusing to overwrite newer state.`
          );

        const last = await trx
          .selectFrom("config_changes")
          .select("config_version")
          .orderBy("config_version", "desc")
          .executeTakeFirst();
        const version = (last?.config_version ?? 0) + 1;
        const newId = randomUUID();
        const now = nowIso();

        const modeUpdate = await trx
          .updateTable("app_settings")
          .set({ value: parsed.before, updated_at: now })
          .where("key", "=", "runtime.mode")
          .where("value", "=", parsed.after)
          .executeTakeFirst();
        if (Number(modeUpdate.numUpdatedRows ?? 0n) !== 1)
          return fail("config-change", id, "Runtime mode changed concurrently; no rollback was applied.");

        const rolledBack = await trx
          .updateTable("config_changes")
          .set({ status: "rolled-back" })
          .where("id", "=", id)
          .where("status", "=", "applied")
          .executeTakeFirst();
        if (Number(rolledBack.numUpdatedRows ?? 0n) !== 1)
          throw new Error("runtime-mode history changed concurrently during rollback");

        const inverseRollback: RuntimeModeRollback = {
          kind: "runtime-mode",
          mode: parsed.after,
          expectedMode: parsed.before,
        };
        await trx
          .insertInto("config_changes")
          .values({
            id: newId,
            area: "runtime-mode",
            actor,
            before: JSON.stringify({ mode: parsed.after }),
            after: JSON.stringify({ mode: parsed.before }),
            reason: `Undo of runtime-mode change v${row.config_version}`,
            config_version: version,
            rollback: JSON.stringify(inverseRollback),
            status: "applied",
            created_at: now,
            applied_at: now,
          })
          .execute();

        return {
          kind: "config-change" as const,
          id,
          ok: true,
          message: `Runtime mode restored to ${parsed.before}.`,
          newChangeId: newId,
          version,
        };
      });
    } catch (error) {
      return fail("config-change", id, safeError(error));
    }
  }

  async #undoRecycleItem(id: string): Promise<OperatorUndoResult> {
    const row = await this.db
      .selectFrom("recycle_items")
      .select(["restored_at", "purged_at"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return fail("recycle-item", id, "Recycle item not found.");
    if (row.restored_at) return fail("recycle-item", id, "Recycle item was already restored.");
    if (row.purged_at) return fail("recycle-item", id, "Recycle item was permanently purged.");
    try {
      await this.restoreRecycleItem(id);
      return {
        kind: "recycle-item",
        id,
        ok: true,
        message: "Recycled file restored to its original path.",
      };
    } catch (error) {
      return fail("recycle-item", id, safeError(error));
    }
  }
}

function parseRuntimeModeChange(
  area: string,
  beforeJson: string,
  afterJson: string,
  rollbackJson: string | null
): ParsedRuntimeModeChange | null {
  if (area !== "runtime-mode" || !rollbackJson) return null;
  const beforeObj = parseObject(beforeJson);
  const afterObj = parseObject(afterJson);
  const rollbackObj = parseObject(rollbackJson);
  const before = beforeObj && isRuntimeMode(beforeObj.mode) ? beforeObj.mode : null;
  const after = afterObj && isRuntimeMode(afterObj.mode) ? afterObj.mode : null;
  const rollbackMode = rollbackObj && isRuntimeMode(rollbackObj.mode) ? rollbackObj.mode : null;
  const expectedMode = rollbackObj && isRuntimeMode(rollbackObj.expectedMode) ? rollbackObj.expectedMode : null;
  if (rollbackObj?.kind !== "runtime-mode" || !before || !after || !rollbackMode || !expectedMode)
    return null;
  if (rollbackMode !== before || expectedMode !== after) return null;
  return {
    before,
    after,
    rollback: { kind: "runtime-mode", mode: rollbackMode, expectedMode },
  };
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isRuntimeMode(value: unknown): value is RuntimeMode {
  return typeof value === "string" && RUNTIME_MODES.includes(value as RuntimeMode);
}

function basename(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  return normalized.split("/").filter(Boolean).at(-1) ?? value;
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function fail(kind: UndoKind, id: string, message: string): OperatorUndoResult {
  return { kind, id, ok: false, message };
}
