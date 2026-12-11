import { z } from "zod";

const time = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative();
const usage = z.object({
  limit: z.number().int().positive().nullable(), used: count.nullable(), remaining: count.nullable(),
  state: z.enum(["unlimited", "ok", "warning", "exhausted", "unknown"]),
  nextExpiryAt: time.nullable(), trackingSince: time.nullable(),
  unknownReason: z.enum(["legacy_window", "invalid_limit", "invalid_ledger", "tracking_unavailable"]).nullable(),
  pacing: z.object({ active: z.boolean(), nextEligibleAt: time.nullable() }).strict(),
}).strict().refine(value => {
  if (value.state === "unknown") return value.used === null && value.remaining === null && value.nextExpiryAt === null && value.unknownReason !== null && !value.pacing.active && value.pacing.nextEligibleAt === null;
  if (value.used === null || value.unknownReason !== null) return false;
  if (value.limit === null) return value.state === "unlimited" && value.remaining === null && !value.pacing.active && value.pacing.nextEligibleAt === null;
  if (value.pacing.active && (!value.pacing.nextEligibleAt || value.used < Math.ceil(value.limit * 0.8) || value.used >= value.limit)) return false;
  if (value.remaining !== Math.max(0, value.limit - value.used)) return false;
  return value.state === (value.used >= value.limit ? "exhausted" : value.used / value.limit >= 0.8 ? "warning" : "ok");
}, "Inconsistent indexer budget usage");

/** Local admitted-attempt ledger; never a provider-account total or calendar-day reset. */
export const indexerBudgetUsagePageSchema = z.object({
  window: z.object({ kind: z.literal("rolling_24h"), asOf: time, startsAt: time }).strict(),
  offset: z.number().int().min(0).max(1_000_000), limit: z.number().int().min(1).max(25), total: count,
  indexers: z.array(z.object({ indexerId: z.string().min(1).max(200), name: z.string(), enabled: z.boolean(), queries: usage, grabs: usage }).strict()).max(25),
}).strict().refine(value =>
  Date.parse(value.window.asOf) - Date.parse(value.window.startsAt) === 86_400_000 &&
  new Set(value.indexers.map(row => row.indexerId)).size === value.indexers.length &&
  value.indexers.length === Math.min(value.limit, Math.max(0, value.total - value.offset)) &&
  value.indexers.every(row => [row.queries, row.grabs].every(item =>
    (item.nextExpiryAt === null || Date.parse(item.nextExpiryAt) >= Date.parse(value.window.asOf)) &&
    (item.pacing.nextEligibleAt === null || Date.parse(item.pacing.nextEligibleAt) > Date.parse(value.window.asOf)))), "Inconsistent rolling budget page");
export type IndexerBudgetUsagePage = z.infer<typeof indexerBudgetUsagePageSchema>;
