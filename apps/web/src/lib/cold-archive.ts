import { rootMovePolicyPath } from "./root-move-actions.js";
export interface ColdArchiveProposal {
  resourceRef: string; title: string; fileCount: number; bytes: number; lastReportedPlayAt: string; targetRootFolderIds: string[];
  handoff: { policy: string; preview: string; review: string; apply: string };
}
export interface ColdArchiveAdvice {
  proposals: ColdArchiveProposal[]; targets: { id: string; label: string }[]; examined: number;
  skipped: { noColdTarget: number; incompleteFiles: number; currentFileUnknown: number; playbackUnknownOrRecent: number; torrentOrOwnershipUnknown: number };
  nextCursor: string | null; incomplete: boolean;
  evidence: { oldestPlayDays: 365; maximumObservationAgeHours: 48; movementRequiresFreshReview: true; activeTorrentObjectsExcluded: true };
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200;
const count = (value: unknown, maximum: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
export function readColdArchiveAdvice(value: unknown, domain: "movie" | "series"): ColdArchiveAdvice | null {
  if (!record(value) || !Array.isArray(value.proposals) || value.proposals.length > 100 || !Array.isArray(value.targets) || value.targets.length > 100 || !count(value.examined, 100) || typeof value.incomplete !== "boolean" || value.nextCursor !== null && !id(value.nextCursor) || !record(value.skipped) || !record(value.evidence)) return null;
  const evidence = value.evidence;
  if (evidence.oldestPlayDays !== 365 || evidence.maximumObservationAgeHours !== 48 || evidence.movementRequiresFreshReview !== true || evidence.activeTorrentObjectsExcluded !== true) return null;
  if (!value.targets.every(target => record(target) && id(target.id) && typeof target.label === "string")) return null;
  const targets = new Set(value.targets.map(target => target.id));
  if (targets.size !== value.targets.length) return null;
  const refs = new Set<string>();
  for (const item of value.proposals) {
    if (!record(item) || typeof item.resourceRef !== "string" || !new RegExp(`^${domain}:[\\da-f]{8}-(?:[\\da-f]{4}-){3}[\\da-f]{12}$`, "i").test(item.resourceRef) || refs.has(item.resourceRef) || typeof item.title !== "string" || !count(item.fileCount, 250) || item.fileCount < 1 || !count(item.bytes, Number.MAX_SAFE_INTEGER) || item.bytes < 1 || typeof item.lastReportedPlayAt !== "string" || !Number.isFinite(Date.parse(item.lastReportedPlayAt)) || !Array.isArray(item.targetRootFolderIds) || !item.targetRootFolderIds.length || !item.targetRootFolderIds.every(target => typeof target === "string" && targets.has(target)) || new Set(item.targetRootFolderIds).size !== item.targetRootFolderIds.length || !record(item.handoff)) return null;
    if (item.handoff.policy !== rootMovePolicyPath(item.resourceRef) || item.handoff.preview !== "/library/root-move-preview" || item.handoff.review !== "/library/root-move-review" || item.handoff.apply !== "/library/root-move-apply") return null;
    refs.add(item.resourceRef);
  }
  const reasons = ["noColdTarget", "incompleteFiles", "currentFileUnknown", "playbackUnknownOrRecent", "torrentOrOwnershipUnknown"];
  const skipped = value.skipped;
  if (Object.keys(skipped).length !== reasons.length || !reasons.every(reason => count(skipped[reason], 100))) return null;
  return value as unknown as ColdArchiveAdvice;
}
