import { profileArchiveReceiptSchema } from "@mediarr/contracts/requests/profileArchive";
export interface ArchiveProfile { id: string; name: string; updatedAt: string; archivedAt: string | null; isDefault: boolean }
export interface ArchiveIntent { id: string; archived: boolean; expectedUpdatedAt: string }
export interface ArchiveFlow extends ArchiveIntent { operationId: string; stage: "preflight" | "issued" | "uncertain" | "saved" | "reviewed"; reviewed?: ArchiveProfile }
export const isArchiveBlocked = (flow: ArchiveFlow | null | undefined) => !!flow && flow.stage !== "saved";
export function claimArchiveFlow(old: ArchiveFlow | null | undefined, operationId: string, intent: ArchiveIntent): ArchiveFlow | null {
  return isArchiveBlocked(old) ? null : { ...intent, operationId, stage: "preflight" };
}
export function settleArchiveFlow(old: ArchiveFlow | null | undefined, operationId: string, stage: ArchiveFlow["stage"] | null): ArchiveFlow | null | undefined {
  if (!old || old.operationId !== operationId) return old;
  return stage === null ? null : { ...old, stage };
}
export function archiveReceiptMatches(value: unknown, intent: ArchiveIntent, operationId: string): boolean {
  const parsed = profileArchiveReceiptSchema.safeParse(value);
  return parsed.success && parsed.data.id === intent.id && parsed.data.operationId === operationId && parsed.data.archived === intent.archived && parsed.data.reviewedUpdatedAt === intent.expectedUpdatedAt;
}
export function readArchiveProfiles(value: unknown): ArchiveProfile[] | null {
  if (!value || typeof value !== "object" || !("profiles" in value) || !Array.isArray(value.profiles)) return null;
  const profiles: ArchiveProfile[] = [];
  for (const row of value.profiles) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id || typeof row.name !== "string" || !row.name.trim() || typeof row.updatedAt !== "string" || !Number.isFinite(Date.parse(row.updatedAt)) || !(row.archivedAt === null || (typeof row.archivedAt === "string" && Number.isFinite(Date.parse(row.archivedAt)))) || typeof row.isDefault !== "boolean") return null;
    profiles.push({ id: row.id, name: row.name, updatedAt: row.updatedAt, archivedAt: row.archivedAt, isDefault: row.isDefault });
  }
  return new Set(profiles.map(row => row.id)).size === profiles.length ? profiles : null;
}
export function partitionArchivedProfiles<T extends { archivedAt: string | null }>(profiles: readonly T[]) {
  return { active: profiles.filter(row => row.archivedAt === null), archived: profiles.filter(row => typeof row.archivedAt === "string" && Number.isFinite(Date.parse(row.archivedAt))), unknown: profiles.filter(row => row.archivedAt !== null && !(typeof row.archivedAt === "string" && Number.isFinite(Date.parse(row.archivedAt)))) };
}
