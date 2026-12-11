import type { Candidate } from "../pages/WorkbenchPage.js";
export interface WorkbenchScanSnapshot {
  jobId: string; status: string; progressCurrent: number | null; progressTotal: number | null; phase: string | null;
  scanned: number; remaining: number; incomplete: boolean; stoppedReason: "interrupted" | "budget" | "complete"; candidates: Candidate[];
}
export const workbenchScanId = (value: unknown): value is string => typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 5000;
export function readWorkbenchScan(value: unknown, expectedId: string, results = false): WorkbenchScanSnapshot | null {
  if (!record(value) || !workbenchScanId(value.jobId) || value.jobId !== expectedId || typeof value.status !== "string" ||
    !count(value.scanned) || !count(value.remaining) || value.scanned + value.remaining < 1 || value.scanned + value.remaining > 5000 ||
    value.progressCurrent !== null && !count(value.progressCurrent) || value.progressTotal !== null && !count(value.progressTotal) ||
    value.phase !== null && typeof value.phase !== "string" || typeof value.incomplete !== "boolean" || !["interrupted", "budget", "complete"].includes(String(value.stoppedReason)) ||
    !Array.isArray(value.candidates) || value.candidates.length > 5000 || results && value.candidates.length !== value.scanned || !value.candidates.every(item => record(item) && typeof item.filePath === "string" && typeof item.fileName === "string" && typeof item.sizeBytes === "number" && ["matched", "review", "unsupported"].includes(String(item.status)))) return null;
  return value as unknown as WorkbenchScanSnapshot;
}
const key = (scope: readonly [string, boolean]) => `mediarr.workbench.scan:${JSON.stringify([...scope, "admin"])}`;
export function rememberedWorkbenchScan(scope: readonly [string, boolean], storage?: Pick<Storage, "getItem">): string | null {
  try { const value = (storage ?? sessionStorage).getItem(key(scope)); return workbenchScanId(value) ? value : null; } catch { return null; }
}
export function rememberWorkbenchScan(scope: readonly [string, boolean], id: string | null, storage?: Pick<Storage, "setItem" | "removeItem">): boolean {
  if (id !== null && !workbenchScanId(id)) return false;
  try { const target = storage ?? sessionStorage; if (id === null) target.removeItem(key(scope)); else target.setItem(key(scope), id); return true; } catch { return false; }
}
export function workbenchScanPoll(query: { state: { status: string; data?: { status: string } | undefined } }): number | false {
  return query.state.status !== "error" && ["queued", "running"].includes(query.state.data?.status ?? "") ? 2000 : false;
}
