import { z } from "zod";
const bytes = z.number().int().nonnegative().safe();
const schema = z.object({ source: z.literal("client-api"), scope: z.literal("configured-default-folders"), state: z.enum(["reported", "unknown"]), reason: z.enum(["unsupported", "not-reported", "stale", "client-unhealthy", "configuration-changed", "read-failed"]).nullable(), observedAt: z.string().datetime().nullable(), folders: z.array(z.object({ role: z.enum(["default-save", "incomplete", "complete"]), freeBytes: bytes.nullable(), totalBytes: bytes.nullable(), approximate: z.boolean(), state: z.enum(["ok", "low", "unknown", "disabled"]) })).max(2), warning: z.object({ minFreeBytes: bytes, enabled: z.boolean(), revision: z.string().min(1).max(64) }) });
export type ReportedClientStorage = z.infer<typeof schema>;
export function readReportedClientStorage(value: unknown, now = Date.now()): ReportedClientStorage | null {
  const parsed = schema.safeParse(value); if (!parsed.success) return null;
  const row = parsed.data;
  if (!row.warning.revision.trim() || row.warning.enabled !== (row.warning.minFreeBytes > 0) || new Set(row.folders.map(folder => folder.role)).size !== row.folders.length) return null;
  if (row.state === "unknown") return row.reason !== null && row.observedAt === null && row.folders.length === 0 ? row : null;
  if (!row.observedAt || row.reason !== null || !row.folders.some(folder => folder.freeBytes !== null)) return null;
  const age = now - Date.parse(row.observedAt);
  if (age < 0 || age > 600_000) return { ...row, state: "unknown", reason: "stale", observedAt: null, folders: [] };
  if (row.folders.some(folder => folder.freeBytes !== null && folder.totalBytes !== null && (folder.totalBytes <= 0 || folder.freeBytes > folder.totalBytes) || folder.state !== (folder.freeBytes === null ? "unknown" : row.warning.minFreeBytes === 0 ? "disabled" : folder.freeBytes < row.warning.minFreeBytes ? "low" : "ok"))) return null;
  return row;
}
export const STORAGE_GIB = 1024 ** 3;
export function storageWarningBytes(value: string): number | null {
  if (!/^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const result = Number(value) * STORAGE_GIB;
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
}
