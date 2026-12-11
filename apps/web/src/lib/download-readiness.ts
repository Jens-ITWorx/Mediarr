import { z } from "zod";
const destinationSchema = z.object({ state: z.enum(["planned", "unknown"]), scope: z.literal("title-folder"), rootLabel: z.string().max(160).nullable(), relativeFolder: z.string().max(512).nullable(), source: z.literal("current-canonical-policy").nullable(), reason: z.enum(["unsupported-domain", "multi-target", "slot-unbound", "root-unavailable", "naming-unknown", "configuration-changed"]).nullable() });
const categorySchema = z.object({ state: z.enum(["match", "changed", "unknown"]), expected: z.string().max(256).nullable(), reported: z.string().max(256).nullable(), observedAt: z.string().datetime().nullable(), reason: z.enum(["not-reported", "identity-unproven", "stale", "client-unhealthy", "configuration-changed"]).nullable() });
export function readDownloadDestination(value: unknown) {
  const parsed = destinationSchema.safeParse(value); if (!parsed.success) return null;
  const row = parsed.data;
  if (row.state === "planned" && (row.source !== "current-canonical-policy" || row.reason !== null || !row.relativeFolder || !row.relativeFolder.trim() || new TextEncoder().encode(row.relativeFolder).byteLength > 120 || /[\\/\p{Cc}]/u.test(row.relativeFolder) || /^[A-Za-z]:/.test(row.relativeFolder) || [".", ".."].includes(row.relativeFolder) || row.rootLabel !== null && (!row.rootLabel.trim() || /[\\/\p{Cc}]/u.test(row.rootLabel) || /^[A-Za-z]:/.test(row.rootLabel)))) return null;
  if (row.state === "unknown" && (row.source !== null || row.relativeFolder !== null || row.rootLabel !== null)) return null;
  return row;
}
export function readDownloadCategoryDrift(value: unknown, now = Date.now()) {
  const parsed = categorySchema.safeParse(value); if (!parsed.success) return null;
  const row = parsed.data;
  if (row.state === "unknown") return row.expected === null && row.reported === null && row.observedAt === null ? row : null;
  if (!row.observedAt || row.reported === null || row.expected === null || row.reason !== null || /\p{Cc}/u.test(row.reported + row.expected) || (row.state === "match") !== (row.expected === row.reported)) return null;
  const age = now - Date.parse(row.observedAt);
  if (age < 0 || age > 600_000) return { ...row, state: "unknown" as const, expected: null, reported: null, observedAt: null, reason: "stale" as const };
  return row;
}
