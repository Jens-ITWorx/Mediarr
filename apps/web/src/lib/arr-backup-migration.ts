export const ARR_BACKUP_LIMIT = 32 * 1024 ** 2;
export type ArrBackupApp = "sonarr" | "radarr";
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
export function validArrBackupFile(file: Pick<File, "name" | "size"> | null): boolean { return !!file && /\.zip$/i.test(file.name) && file.size > 0 && file.size <= ARR_BACKUP_LIMIT; }
/** Bytes exist only in this request stack, never in query data or mutation variables. */
export async function arrBackupBase64(file: Pick<File, "name" | "size" | "arrayBuffer">): Promise<string> {
  if (!validArrBackupFile(file)) throw new Error();
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength !== file.size || bytes.byteLength > ARR_BACKUP_LIMIT) throw new Error();
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length; start += 16_384) chunks.push(String.fromCharCode(...bytes.subarray(start, start + 16_384)));
  return btoa(chunks.join(""));
}
export function readArrBackupPreview(value: unknown, app: ArrBackupApp, validPlan: (value: unknown) => boolean): { reportId: string; plan: unknown } | null {
  if (!record(value) || !uuid(value.reportId) || !record(value.plan) || !record(value.plan.source) || value.plan.source.app !== app || typeof value.plan.source.location !== "string" || !/^backup-sha256:[a-f0-9]{64}$/.test(value.plan.source.location) || !validPlan(value.plan)) return null;
  return { reportId: value.reportId, plan: value.plan };
}
export function readArrBackupApplied(value: unknown, app: ArrBackupApp, reportId: string, validPlan: (value: unknown) => boolean) {
  const preview = readArrBackupPreview(value, app, validPlan);
  if (!preview || !record(value) || value.previewReportId !== reportId || !record(value.result) || !Array.isArray(value.result.failed) || ![value.result.created, value.result.merged, value.result.skipped].every(count => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)) return null;
  return { reportId: preview.reportId, created: value.result.created as number, merged: value.result.merged as number, skipped: value.result.skipped as number, failed: value.result.failed.length };
}
