export interface CleanupCandidate {
  id: string; source: "watched-old" | "recycle" | "redundant-representation" | "byte-duplicate"; title: string; fileAssetIds: string[];
  retainAssetIds?: string[];
  fileEstimates?: { fileAssetId: string; libraryBytes: number; potentialDiskBytes: number | null }[];
  libraryBytes: number; potentialDiskBytes: number | null; lastPlayedAt: string | null;
  review: { kind: "library-deletion"; mediaKind: "movie" | "series"; identityId: string }
    | { kind: "recycle-retention"; recycleId: string; retentionUntil: string }
    | { kind: "representation-retention"; profileId: string; fileAssetId: string }
    | { kind: "byte-duplicate-plan"; planId: string; revision: string; proof: "recorded-full-sha256"; recordedAt: string; surface: "storage-audio" | "studio-generic" };
}
export interface CleanupAdvice {
  version: 1; generatedAt: string; olderThanDays: number; evidenceMaxAgeDays: number; rootId: string | null; targetBytes: number | null; truncated: boolean;
  candidates: CleanupCandidate[]; nextCursor: string | null; skippedParents: string[];
  selection: { ids: string[]; libraryBytes: number; potentialDiskBytes: number; targetCoveredByEstimate: boolean; blockedIds: string[]; unavailableIds: string[] };
  immediateFreedBytes: 0; requiresFreshReview: true;
}
export type WeeklyCleanupAdvice = { available: false; candidates: []; nextOffset: null } | {
  available: true; week: string; observedAt: string; complete: boolean; incomplete: boolean; budgetLimited: boolean;
  coverage: "captured-public-proposals-only"; candidates: CleanupCandidate[]; nextOffset: number | null;
};
export interface CleanupRequest { olderThanDays: number; targetBytes?: number; cursor?: string; manualSelection?: boolean; selectedIds?: string[] }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const bytes = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const uuid = (value: unknown): value is string => typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const ids = (value: unknown, limit: number): value is string[] => Array.isArray(value) && value.length <= limit && value.every(id => typeof id === "string" && id.length > 0 && id.length <= 512) && new Set(value).size === value.length;
export function cleanupRequest(targetGiB: string, ageDays: string): CleanupRequest | null {
  const olderThanDays = Number(ageDays), targetBytes = targetGiB.trim() ? Math.ceil(Number(targetGiB) * 1024 ** 3) : undefined;
  if (!/^\d+$/.test(ageDays) || !Number.isInteger(olderThanDays) || olderThanDays < 30 || olderThanDays > 3650 || targetBytes !== undefined && (!/^\d+(?:\.\d+)?$/.test(targetGiB.trim()) || !bytes(targetBytes) || targetBytes < 1)) return null;
  return { olderThanDays, ...(targetBytes === undefined ? {} : { targetBytes }) };
}
export function cleanupParams(request: CleanupRequest): URLSearchParams {
  const params = new URLSearchParams({ olderThanDays: String(request.olderThanDays) });
  if (request.targetBytes !== undefined) params.set("targetBytes", String(request.targetBytes));
  if (request.cursor) params.set("cursor", request.cursor);
  if (request.manualSelection) params.set("manualSelection", "true");
  for (const id of request.selectedIds ?? []) params.append("selectedIds", id);
  return params;
}
function readCandidates(value: unknown, maximum: number): CleanupCandidate[] | null {
  if (!Array.isArray(value) || value.length > maximum) return null;
  const seen = new Set<string>();
  for (const item of value) {
    if (!record(item) || typeof item.id !== "string" || !item.id || item.id.length > 300 || seen.has(item.id) || !["watched-old", "recycle", "redundant-representation", "byte-duplicate"].includes(String(item.source)) || typeof item.title !== "string" || !bytes(item.libraryBytes) || item.libraryBytes < 1 || item.potentialDiskBytes !== null && (!bytes(item.potentialDiskBytes) || item.potentialDiskBytes > item.libraryBytes) || item.lastPlayedAt !== null && !date(item.lastPlayedAt) || !ids(item.fileAssetIds, 5000) || !item.fileAssetIds.every(uuid) || !record(item.review)) return null;
    const assets = item.fileAssetIds;
    const retained = item.retainAssetIds;
    if (retained !== undefined && (!ids(retained, 5000) || !retained.every(uuid) || retained.some(id => assets.includes(id)))) return null;
    const review = item.review;
    if (item.source === "watched-old" && (review.kind !== "library-deletion" || !["movie", "series"].includes(String(review.mediaKind)) || !uuid(review.identityId) || item.id !== `${review.mediaKind}:${review.identityId}` || !date(item.lastPlayedAt) || item.fileAssetIds.length === 0)) return null;
    if (item.source === "recycle" && (review.kind !== "recycle-retention" || !uuid(review.recycleId) || item.id !== `recycle:${review.recycleId}` || !date(review.retentionUntil) || item.fileAssetIds.length !== 0 || item.potentialDiskBytes !== null)) return null;
    if (item.source === "redundant-representation" && (review.kind !== "representation-retention" || typeof review.profileId !== "string" || !review.profileId || review.profileId.length > 200 || !uuid(review.fileAssetId) || !assets.includes(review.fileAssetId) || !retained?.length)) return null;
    if (item.source === "byte-duplicate" && (review.kind !== "byte-duplicate-plan" || !uuid(review.planId) || item.id !== `duplicate:${review.planId}` || typeof review.revision !== "string" || !/^[a-f0-9]{64}$/.test(review.revision) || review.proof !== "recorded-full-sha256" || !date(review.recordedAt) || !["storage-audio", "studio-generic"].includes(String(review.surface)) || !retained?.length)) return null;
    if (item.source !== "recycle") {
      if (!Array.isArray(item.fileEstimates) || item.fileEstimates.length !== assets.length || new Set(item.fileEstimates.map(file => file?.fileAssetId)).size !== item.fileEstimates.length || !item.fileEstimates.every(file => record(file) && uuid(file.fileAssetId) && assets.includes(file.fileAssetId) && bytes(file.libraryBytes) && file.libraryBytes > 0 && (file.potentialDiskBytes === null || bytes(file.potentialDiskBytes) && file.potentialDiskBytes <= file.libraryBytes))) return null;
      const library = item.fileEstimates.reduce((sum, file) => sum + file.libraryBytes, 0), potential = item.fileEstimates.some(file => file.potentialDiskBytes === null) ? null : item.fileEstimates.reduce((sum, file) => sum + file.potentialDiskBytes, 0);
      if (!bytes(library) || item.libraryBytes !== library || item.potentialDiskBytes !== potential) return null;
    }
    seen.add(item.id);
  }
  return value as CleanupCandidate[];
}
export function readCleanupAdvice(value: unknown): CleanupAdvice | null {
  if (!record(value) || value.version !== 1 || !date(value.generatedAt) || !Number.isInteger(value.olderThanDays) || Number(value.olderThanDays) < 30 || Number(value.olderThanDays) > 3650 || !Number.isInteger(value.evidenceMaxAgeDays) || Number(value.evidenceMaxAgeDays) < 1 || value.rootId !== null && typeof value.rootId !== "string" || value.targetBytes !== null && (!bytes(value.targetBytes) || value.targetBytes < 1) || typeof value.truncated !== "boolean" || value.immediateFreedBytes !== 0 || value.requiresFreshReview !== true || value.nextCursor !== null && (typeof value.nextCursor !== "string" || value.nextCursor.length > 8192) || !ids(value.skippedParents, 5000) || !record(value.selection)) return null;
  const candidates = readCandidates(value.candidates, 5400);
  if (!candidates) return null;
  const byId = new Map(candidates.map(item => [item.id, item])), selection = value.selection;
  if (!ids(selection.ids, 5400) || !selection.ids.every(id => byId.has(id)) || !ids(selection.blockedIds, 5400) || !ids(selection.unavailableIds, 100) || !bytes(selection.libraryBytes) || !bytes(selection.potentialDiskBytes) || typeof selection.targetCoveredByEstimate !== "boolean") return null;
  let library = 0, potential = 0;
  const used = new Set<string>(), retained = new Set<string>();
  for (const id of selection.ids) {
    const candidate = byId.get(id)!;
    if (candidate.fileAssetIds.some(asset => retained.has(asset)) || candidate.retainAssetIds?.some(asset => used.has(asset))) return null;
    for (const file of candidate.fileEstimates ?? [{ fileAssetId: candidate.id, libraryBytes: candidate.libraryBytes, potentialDiskBytes: candidate.potentialDiskBytes }]) {
      if (!used.has(file.fileAssetId)) { library += file.libraryBytes; potential += file.potentialDiskBytes ?? 0; used.add(file.fileAssetId); }
    }
    candidate.retainAssetIds?.forEach(asset => retained.add(asset));
  }
  if (!bytes(library) || !bytes(potential) || selection.libraryBytes !== library || selection.potentialDiskBytes !== potential || selection.targetCoveredByEstimate !== (value.targetBytes !== null && potential >= value.targetBytes)) return null;
  return value as unknown as CleanupAdvice;
}
export function readWeeklyCleanupAdvice(value: unknown, offset: number): WeeklyCleanupAdvice | null {
  if (!record(value) || typeof value.available !== "boolean") return null;
  if (!value.available) return Array.isArray(value.candidates) && value.candidates.length === 0 && value.nextOffset === null ? { available: false, candidates: [], nextOffset: null } : null;
  if (!date(value.week) || !date(value.observedAt) || typeof value.complete !== "boolean" || typeof value.incomplete !== "boolean" || typeof value.budgetLimited !== "boolean" || value.coverage !== "captured-public-proposals-only" || value.nextOffset !== null && (!bytes(value.nextOffset) || value.nextOffset <= offset || value.nextOffset > 5000)) return null;
  const candidates = readCandidates(value.candidates, 50);
  if (!candidates || candidates.some(item => item.source !== "watched-old")) return null;
  return value as unknown as WeeklyCleanupAdvice;
}
export function cleanupKnownEstimate(candidates: CleanupCandidate[]): number | null {
  const files = new Map<string, { bytes: number; potential: number | null }>();
  for (const candidate of candidates) for (const file of candidate.fileEstimates ?? []) {
    const old = files.get(file.fileAssetId);
    files.set(file.fileAssetId, { bytes: file.libraryBytes, potential: old && (old.bytes !== file.libraryBytes || old.potential !== file.potentialDiskBytes) ? null : file.potentialDiskBytes });
  }
  const total = [...files.values()].reduce((sum, file) => sum + (file.potential ?? 0), 0);
  return bytes(total) ? total : null;
}
