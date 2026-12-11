import { t } from "../i18n/messages.js";

export interface SeriesSearchRequest {
  id: string; state: string; syncJobId: string | null; jobId: string | null;
  registered: number; error: string | null; updatedAt: string; createdAt: string;
  counts: Record<string, number>;
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
export function parseSeriesSearchRequests(value: unknown): { requests: SeriesSearchRequest[] } {
  const fail = (): never => { throw new Error(t("seriesSearchPanel.searchStatusUnavailable")); };
  if (!object(value) || !Array.isArray(value.requests) || value.requests.length > 1000) return fail();
  const seen = new Set<string>();
  for (const row of value.requests) {
    if (!object(row) || !text(row.id) || seen.has(row.id) || !text(row.state) || !text(row.updatedAt) || !text(row.createdAt) ||
        !count(row.registered) || !object(row.counts) || !Object.values(row.counts).every(count) ||
        !(row.error === null || typeof row.error === "string") ||
        ![row.jobId, row.syncJobId].every(id => id === null || text(id))) return fail();
    seen.add(row.id);
  }
  return value as unknown as { requests: SeriesSearchRequest[] };
}
export function readSeriesSearchReceipt(value: unknown): string {
  if (!object(value) || value.status !== "scheduled" || !text(value.requestId))
    throw new Error(t("mediaSearchActions.reviewCurrentState"));
  return value.requestId;
}
export function requireSeriesSearchReceipt(value: unknown, requestId: string): void {
  if (readSeriesSearchReceipt(value) !== requestId) throw new Error(t("mediaSearchActions.reviewCurrentState"));
}
