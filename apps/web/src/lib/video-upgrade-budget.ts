import { z } from "zod";
import { storageWarningBytes } from "./client-reported-storage.js";

const bytes = z.number().int().nonnegative().safe();
const schema = z.object({
  enabled: z.boolean(), valid: z.boolean(), weeklyLimitBytes: bytes.positive().nullable(),
  weekStart: z.iso.datetime(), resetsAt: z.iso.datetime(), timeZone: z.literal("UTC"),
  accounting: z.literal("payload-byte-admission"), coverage: z.literal("admissions-since-enabled"),
  accountingStartedAt: z.iso.datetime().nullable(), chargedBytes: bytes.nullable(), reservedBytes: bytes.nullable(),
  recordedDownloadedBytes: bytes.nullable(), remainingBytes: bytes.nullable(), legacyActiveUnaccounted: z.boolean(),
  exhausted: z.boolean(), revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export function readVideoUpgradeBudget(value: unknown, now = Date.now()) {
  const parsed = schema.safeParse(value); if (!parsed.success) return null;
  const budget = parsed.data, start = Date.parse(budget.weekStart), end = Date.parse(budget.resetsAt);
  if (end - start !== 7 * 86400_000 || now < start || now >= end) return null;
  if (!budget.enabled) return budget.valid && budget.weeklyLimitBytes === null &&
    budget.chargedBytes === 0 && budget.reservedBytes === 0 && budget.recordedDownloadedBytes === 0 &&
    budget.remainingBytes === null && !budget.legacyActiveUnaccounted && !budget.exhausted ? budget : null;
  if (!budget.valid) return budget.chargedBytes === null && budget.reservedBytes === null &&
    budget.recordedDownloadedBytes === null && budget.remainingBytes === null && budget.exhausted ? budget : null;
  if (budget.weeklyLimitBytes === null || budget.chargedBytes === null || budget.reservedBytes === null ||
    budget.recordedDownloadedBytes === null || budget.remainingBytes !== Math.max(0, budget.weeklyLimitBytes - budget.chargedBytes) ||
    budget.chargedBytes < budget.reservedBytes || budget.chargedBytes < budget.recordedDownloadedBytes ||
    budget.exhausted !== (budget.chargedBytes >= budget.weeklyLimitBytes)) return null;
  return budget;
}

export function videoUpgradeBudgetPayload(enabled: boolean, gib: string, revision: string) {
  if (!/^[a-f0-9]{64}$/.test(revision)) return null;
  if (!enabled) return { weeklyLimitBytes: null, expectedRevision: revision };
  const value = storageWarningBytes(gib);
  return value !== null && value > 0 ? { weeklyLimitBytes: value, expectedRevision: revision } : null;
}

const hold = z.object({ reason: z.enum(["weekly-limit", "legacy-active", "invalid-budget"]), resetsAt: z.iso.datetime() });
export function readVideoUpgradeBudgetHold(value: unknown) {
  const parsed = hold.safeParse(value); return parsed.success ? parsed.data : null;
}
