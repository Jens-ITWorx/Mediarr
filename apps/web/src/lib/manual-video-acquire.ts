export interface ManualVideoIntent {
  actor: string; adult: boolean; role: string;
  resourceRef: string; representationTag: string; attemptId: string; snapshotId: string; configFingerprint: string; groupKey: string; comparisonFingerprint: string | null; legacyPack: boolean;
  /** "Grab anyway": the exact refusal reasons the operator accepted. */
  override?: string[];
}
/** The reasons a candidate is refused right now (the delay window counts as one). */
export const refusalReasons = (candidate: { accepted: boolean; pending: boolean; rejections: string[] }): string[] =>
  candidate.accepted && !candidate.pending && !candidate.rejections.length ? [] : candidate.pending && !candidate.rejections.length ? ["delay profile window is still active"] : candidate.rejections;
const sameReasons = (a: string[] | undefined, b: string[] | undefined) =>
  JSON.stringify([...new Set(a ?? [])].sort()) === JSON.stringify([...new Set(b ?? [])].sort());
export interface ManualVideoFlow { operationId: string; intent: ManualVideoIntent; stage: "confirming" | "preflight" | "issued" | "uncertain" | "accepted"; grabId?: string }
export const isVideoSearchRef = (ref: string) => /^(?:movie|episode|season|seasons|series):/.test(ref);
export const manualVideoBlocked = (flow: ManualVideoFlow | null | undefined) => !!flow && flow.stage !== "accepted";
export const sameManualVideoIntent = (a: ManualVideoIntent, b: ManualVideoIntent) => a.actor === b.actor && a.adult === b.adult && a.role === b.role && a.resourceRef === b.resourceRef && a.representationTag === b.representationTag && a.attemptId === b.attemptId && a.snapshotId === b.snapshotId && a.configFingerprint === b.configFingerprint && a.groupKey === b.groupKey && a.comparisonFingerprint === b.comparisonFingerprint && a.legacyPack === b.legacyPack && sameReasons(a.override, b.override);
export const overrideStillMatches = (override: string[] | undefined, current: string[] | null) =>
  !!override?.length && current !== null && current.length > 0 && sameReasons(override, current);
export function claimManualVideo(old: ManualVideoFlow | null | undefined, operationId: string, intent: ManualVideoIntent): ManualVideoFlow | null {
  return manualVideoBlocked(old) || old?.stage === "accepted" && sameManualVideoIntent(old.intent, intent) ? null : { operationId, intent: { ...intent }, stage: "confirming" };
}
export function settleManualVideo(old: ManualVideoFlow | null | undefined, operationId: string, stage: ManualVideoFlow["stage"] | null, grabId?: string): ManualVideoFlow | null | undefined {
  if (!old || old.operationId !== operationId) return old;
  return stage === null ? null : { ...old, stage, ...(grabId ? { grabId } : {}) };
}
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
/** Existing canonical receipt binds exact attempt and group; no invented operation/reconciliation API. */
export function manualVideoGrabReceipt(value: unknown, intent: ManualVideoIntent): string | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  return row.status === "grabbed" && row.attemptId === intent.attemptId && row.groupKey === intent.groupKey && uuid(row.grabId) && uuid(row.snapshotId) ? row.grabId : null;
}

/** Issued mutation state survives ordinary query removal; only actual issued errors are unknown. */
export function manualVideoMutationFence(states: readonly { status: string }[]): boolean { return states.some(state => state.status === "pending" || state.status === "error"); }
