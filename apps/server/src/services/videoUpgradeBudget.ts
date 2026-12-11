import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { VIDEO_UPGRADE_BUDGET_KEY, parseVideoUpgradeBudgetPolicy, readVideoUpgradeBudget, upgradeBudgetPolicyRevision, withVideoUpgradeBudgetLock } from "@mediarr/acquisition";

export const videoUpgradeBudgetBody = z.object({ weeklyLimitBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export async function readVideoUpgradeBudgetSettings(db: Db) {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", VIDEO_UPGRADE_BUDGET_KEY).executeTakeFirst();
  const policy = parseVideoUpgradeBudgetPolicy(row?.value);
  return { ...await readVideoUpgradeBudget(db, new Date(), row ?? null), revision: upgradeBudgetPolicyRevision(row?.value), accountingStartedAt: policy.enabledAt };
}
export async function saveVideoUpgradeBudgetSettings(db: Db, input: z.infer<typeof videoUpgradeBudgetBody>, authorize: (trx: Db) => Promise<void>) {
  const { expectedRevision, weeklyLimitBytes } = videoUpgradeBudgetBody.parse(input);
  return db.transaction().execute(async trx => {
    // Authority lock precedes the budget lock on every configuration writer. The dispatch path
    // only takes the budget lock and performs no external effects inside its transaction.
    await authorize(trx);
    return withVideoUpgradeBudgetLock(trx, async connection => {
      const row = await connection.selectFrom("app_settings").select("value").where("key", "=", VIDEO_UPGRADE_BUDGET_KEY).executeTakeFirst();
      const changed = () => new AppError(ErrorCode.CONFLICT, "Upgrade budget changed; refresh before saving.", 409);
      if (upgradeBudgetPolicyRevision(row?.value) !== expectedRevision) throw changed();
      const previous = parseVideoUpgradeBudgetPolicy(row?.value), at = nowIso();
      const enabledAt = weeklyLimitBytes === null ? null : previous.valid && previous.weeklyLimitBytes !== null ? previous.enabledAt : at;
      const value = JSON.stringify({ weeklyLimitBytes, enabledAt });
      if (row) {
        const result = await connection.updateTable("app_settings").set({ value, updated_at: at }).where("key", "=", VIDEO_UPGRADE_BUDGET_KEY).where("value", "=", row.value).executeTakeFirst();
        if (result.numUpdatedRows !== 1n) throw changed();
      } else {
        const result = await connection.insertInto("app_settings").values({ key: VIDEO_UPGRADE_BUDGET_KEY, value, updated_at: at }).onConflict(c => c.column("key").doNothing()).returning("key").executeTakeFirst();
        if (!result) throw changed();
      }
      return { ok: true as const };
    });
  });
}
