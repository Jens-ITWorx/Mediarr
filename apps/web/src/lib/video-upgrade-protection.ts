import { videoUpgradeProtectionReceiptSchema, videoUpgradeProtectionSnapshotSchema, type VideoUpgradeProtectionSnapshot } from "@mediarr/contracts";
export type ProtectionKind = "movie" | "series";
export interface ProtectionIntent { kind: ProtectionKind; id: string; protected: boolean; expectedRevision: string }
export interface ProtectionFlow extends ProtectionIntent {
  operationId: string;
  stage: "preflight" | "issued" | "uncertain" | "reviewed" | "saved";
  snapshot?: VideoUpgradeProtectionSnapshot;
}
export function protectionSnapshot(value: unknown, kind: ProtectionKind, id: string): VideoUpgradeProtectionSnapshot | null {
  const parsed = videoUpgradeProtectionSnapshotSchema.safeParse(value);
  return parsed.success && parsed.data.kind === kind && parsed.data.id === id ? parsed.data : null;
}
export function protectionReceipt(value: unknown, intent: ProtectionIntent, operationId: string): VideoUpgradeProtectionSnapshot | null {
  const parsed = videoUpgradeProtectionReceiptSchema.safeParse(value);
  return parsed.success && parsed.data.operationId === operationId && parsed.data.reviewedRevision === intent.expectedRevision && parsed.data.snapshot.kind === intent.kind && parsed.data.snapshot.id === intent.id && parsed.data.snapshot.protected === intent.protected ? parsed.data.snapshot : null;
}
export const protectionBlocked = (flow: ProtectionFlow | null | undefined) => !!flow && flow.stage !== "saved";
export function claimProtection(old: ProtectionFlow | null | undefined, operationId: string, intent: ProtectionIntent): ProtectionFlow | null {
  return protectionBlocked(old) ? null : { ...intent, operationId, stage: "preflight" };
}
export function settleProtection(old: ProtectionFlow | null | undefined, operationId: string, stage: ProtectionFlow["stage"] | null, snapshot?: VideoUpgradeProtectionSnapshot): ProtectionFlow | null | undefined {
  if (!old || old.operationId !== operationId) return old;
  if (stage === null) return null;
  return { ...old, stage, ...(snapshot ? { snapshot: { ...snapshot } } : {}) };
}
export function protectionPath(kind: ProtectionKind, id: string) { return `/library/${kind}/${encodeURIComponent(id)}/upgrade-protection`; }
