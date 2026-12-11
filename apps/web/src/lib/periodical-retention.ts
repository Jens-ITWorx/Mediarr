export interface PeriodicalRetentionView {
  identityId: string; title: string; retentionKeepLatest: number | null; retentionAction: "recycle" | "archive";
  archiveRootFolderId: string | null; retentionRevision: string | null;
}
export interface PeriodicalRetentionDraft { mode: "keep" | "recycle" | "archive"; keep: string; archiveRootFolderId: string }
export interface PeriodicalArchiveTarget { id: string; label: string | null }
export interface PeriodicalRetentionPayload { retentionKeepLatest: number | null; retentionAction: "recycle" | "archive"; archiveRootFolderId: string | null }
export interface PeriodicalRetentionPreview {
  action: "recycle" | "archive"; keepLatest: number; candidateCount: number; bytes: number | null;
  protectedCount: number; needsReviewCount: number; sizeConfidence: "registered"; requiresFreshProof: true;
  rows: { issueId: string; title: string }[]; incomplete: boolean;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const opaque = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function readPeriodicalRetention(value: unknown, id: string): PeriodicalRetentionView | null {
  if (!record(value) || !record(value.publication)) return null;
  const row = value.publication;
  if (row.identityId !== id || typeof row.title !== "string" || !["recycle", "archive"].includes(String(row.retentionAction)) || row.retentionKeepLatest !== null && (!count(row.retentionKeepLatest) || row.retentionKeepLatest < 1 || row.retentionKeepLatest > 10_000) || row.archiveRootFolderId !== null && !opaque(row.archiveRootFolderId) || row.retentionRevision !== null && !opaque(row.retentionRevision)) return null;
  return { identityId: id, title: row.title, retentionAction: row.retentionAction === "archive" ? "archive" : "recycle", retentionKeepLatest: row.retentionKeepLatest, archiveRootFolderId: row.archiveRootFolderId, retentionRevision: row.retentionRevision };
}
export function readPeriodicalArchiveTargets(value: unknown): { targets: PeriodicalArchiveTarget[]; incomplete: boolean } | null {
  if (!record(value) || !Array.isArray(value.targets) || value.targets.length > 100 || typeof value.incomplete !== "boolean" || !value.targets.every(row => record(row) && opaque(row.id) && (row.label === null || typeof row.label === "string")) || new Set(value.targets.map(row => row.id)).size !== value.targets.length) return null;
  return value as unknown as { targets: PeriodicalArchiveTarget[]; incomplete: boolean };
}
export const periodicalRetentionDraft = (view: PeriodicalRetentionView): PeriodicalRetentionDraft => ({ mode: view.retentionKeepLatest === null ? "keep" : view.retentionAction, keep: view.retentionKeepLatest === null ? "" : String(view.retentionKeepLatest), archiveRootFolderId: view.archiveRootFolderId ?? "" });
export function periodicalRetentionPayload(draft: PeriodicalRetentionDraft, targets: readonly PeriodicalArchiveTarget[]): PeriodicalRetentionPayload | null {
  if (draft.mode === "keep") return { retentionKeepLatest: null, retentionAction: "recycle", archiveRootFolderId: null };
  const keep = Number(draft.keep.trim());
  if (!/^\d+$/.test(draft.keep.trim()) || !Number.isSafeInteger(keep) || keep < 1 || keep > 10_000 || draft.mode === "archive" && !targets.some(target => target.id === draft.archiveRootFolderId)) return null;
  return { retentionKeepLatest: keep, retentionAction: draft.mode, archiveRootFolderId: draft.mode === "archive" ? draft.archiveRootFolderId : null };
}
export function readPeriodicalRetentionPreview(value: unknown, payload: PeriodicalRetentionPayload): PeriodicalRetentionPreview | null {
  if (!record(value) || value.action !== payload.retentionAction || value.keepLatest !== payload.retentionKeepLatest || !count(value.candidateCount) || value.bytes !== null && !count(value.bytes) || !count(value.protectedCount) || !count(value.needsReviewCount) || value.sizeConfidence !== "registered" || value.requiresFreshProof !== true || typeof value.incomplete !== "boolean" || !Array.isArray(value.rows) || value.rows.length > 100 || value.rows.length > value.candidateCount || !value.rows.every(row => record(row) && opaque(row.issueId) && typeof row.title === "string")) return null;
  return value as unknown as PeriodicalRetentionPreview;
}
export function periodicalCreationRetention(mode: "recycle" | "archive", keep: string): { retentionKeepLatest?: number | null } {
  return mode === "archive" ? { retentionKeepLatest: null } : keep.trim() ? { retentionKeepLatest: Number(keep) } : {};
}
