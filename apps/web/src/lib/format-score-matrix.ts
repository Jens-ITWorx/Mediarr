import { type formatScoreMatrixApplySchema, formatScoreMatrixReceiptSchema, formatScoreMatrixSnapshotSchema, type FormatScoreMatrixSnapshot } from "@mediarr/contracts";
export type MatrixSnapshot = FormatScoreMatrixSnapshot;
export type MatrixApply = ReturnType<typeof formatScoreMatrixApplySchema.parse>;
export interface MatrixFlow { operationId: string; stage: "preflight" | "issued" | "uncertain" | "saved"; request: MatrixApply }
export const matrixFlowBlocked = (flow: MatrixFlow | null | undefined) => !!flow && flow.stage !== "saved";
export function claimMatrixFlow(old: MatrixFlow | null | undefined, request: MatrixApply): MatrixFlow | null {
  return matrixFlowBlocked(old) ? null : { operationId: request.operationId, stage: "preflight", request: structuredClone(request) };
}
export function settleMatrixFlow(old: MatrixFlow | null | undefined, operationId: string, stage: MatrixFlow["stage"] | null): MatrixFlow | null | undefined {
  if (!old || old.operationId !== operationId) return old;
  return stage === null ? null : { ...old, stage };
}
export function matrixSnapshot(value: unknown, selected: readonly string[], offset: number, baseline?: MatrixSnapshot): MatrixSnapshot | null {
  const parsed = formatScoreMatrixSnapshotSchema.safeParse(value);
  if (!parsed.success) return null;
  const next = parsed.data, ids = next.profiles.map(profile => profile.id);
  if (selected.length < 1 || selected.length > 5 || new Set(selected).size !== selected.length || ids.length !== selected.length || selected.some(id => !ids.includes(id)) || next.paging.offset !== offset || next.paging.limit !== 50 || new Set(next.rows.map(row => row.id)).size !== next.rows.length || next.rows.length !== Math.max(0, Math.min(50, next.paging.total - offset))) return null;
  if (next.profiles.some(profile => profile.cells.length !== next.rows.length || new Set(profile.cells.map(cell => cell.formatId)).size !== next.rows.length || profile.cells.some(cell => !next.rows.some(row => row.id === cell.formatId) || (cell.present === false && cell.score !== 0)))) return null;
  if (baseline && (next.catalogRevision !== baseline.catalogRevision || next.paging.total !== baseline.paging.total || next.profiles.some(profile => {
    const old = baseline.profiles.find(row => row.id === profile.id);
    return !old || old.updatedAt !== profile.updatedAt || old.revision !== profile.revision;
  }))) return null;
  return next;
}
const cellSignature = (cells: readonly { formatId: string; score: number | null }[]) => JSON.stringify([...cells].sort((a, b) => a.formatId.localeCompare(b.formatId)));
export function matrixReceiptMatches(value: unknown, request: MatrixApply): boolean {
  const parsed = formatScoreMatrixReceiptSchema.safeParse(value);
  if (!parsed.success || parsed.data.operationId !== request.operationId || parsed.data.catalogRevision !== request.expectedCatalogRevision || parsed.data.profiles.length !== request.profiles.length) return false;
  return request.profiles.every(profile => {
    const ack = parsed.data.profiles.find(row => row.id === profile.id);
    // The editor submits only actual differences from its reviewed baseline.
    return !!ack && ack.changed === (profile.cells.length > 0) && ack.reviewedUpdatedAt === profile.expectedUpdatedAt && ack.reviewedRevision === profile.expectedRevision && cellSignature(ack.appliedCells) === cellSignature(profile.cells);
  });
}

/** A configured weight is not a release match score. Never turn invalid/empty input into zero. */
export function parseMatrixScore(value: string): number | null {
  if (!value.trim()) return null;
  const score = Number(value);
  return Number.isFinite(score) ? score : null;
}
export function configuredScoreSum(scores: Readonly<Record<string, unknown>>): number | null {
  let sum = 0;
  for (const value of Object.values(scores)) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    sum += value; if (!Number.isFinite(sum)) return null;
  }
  return sum;
}
/** Missing key in a valid score map uses canonical zero; malformed present values remain unknown. */
export function matrixCellScore(scores: Readonly<Record<string, unknown>>, formatId: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(scores, formatId)) return 0;
  const value = scores[formatId];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
export interface MatrixCellDraft { profileId: string; formatId: string; value: string | null }
export function matrixDraftSum(scores: Readonly<Record<string, unknown>>, profileId: string, draft: readonly MatrixCellDraft[]): number | null {
  const next: Record<string, unknown> = Object.assign(Object.create(null), scores);
  for (const cell of draft) if (cell.profileId === profileId) {
    if (cell.value === null) delete next[cell.formatId];
    else { const value = parseMatrixScore(cell.value); if (value === null) return null; next[cell.formatId] = value; }
  }
  return configuredScoreSum(next);
}
