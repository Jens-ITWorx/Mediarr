import { videoComparisonSchema, type VideoComparison, type VideoComparisonReview } from "@mediarr/contracts";
import type { Candidate } from "../components/CandidateRow.js";
export interface VideoSearchTicket { resourceRef: string; representationTag: string; attemptId: string; snapshotId: string; configFingerprint: string }
export function videoComparisonPath(ticket: VideoSearchTicket) {
  const query = new URLSearchParams({ resourceRef: ticket.resourceRef, attemptId: ticket.attemptId, snapshotId: ticket.snapshotId, configFingerprint: ticket.configFingerprint });
  if (ticket.representationTag) query.set("representationTag", ticket.representationTag);
  return `/search/video-comparison?${query}`;
}
export function readVideoComparison(value: unknown, ticket: VideoSearchTicket): VideoComparison | null {
  const parsed = videoComparisonSchema.safeParse(value);
  return parsed.success && parsed.data.resourceRef === ticket.resourceRef && parsed.data.representationTag === (ticket.representationTag || null) && parsed.data.representationSlotKey === null && parsed.data.attemptId === ticket.attemptId && parsed.data.snapshotId === ticket.snapshotId && parsed.data.configFingerprint === ticket.configFingerprint ? parsed.data : null;
}
export function videoComparisonEligibility(value: VideoComparison | null | undefined, groupKey: string): { lane: "reviewed" | "pack" | "blocked"; review: VideoComparisonReview | null } {
  if (!value || !value.candidateGroupsComplete || !["recorded", "missing", "not-comparable"].includes(value.state)) return { lane: "blocked", review: null };
  const group = value.candidateGroups.find(group => group.groupKey === groupKey);
  if (!group) return { lane: "blocked", review: null };
  if (group.reason === "pack" || value.state === "not-comparable" && value.reasons.includes("pack_scope")) return { lane: "pack", review: null };
  return group.comparable && value.fingerprint !== null ? { lane: "reviewed", review: { snapshotId: value.snapshotId, configFingerprint: value.configFingerprint, fingerprint: value.fingerprint } } : { lane: "blocked", review: null };
}
/** Recorded media versus advertised release size: not required physical disk space. */
export function comparisonSizeDelta(value: VideoComparison, candidate: Pick<Candidate, "groupKey" | "sizeBytes">): number | null {
  if (value.state !== "recorded" || !videoComparisonEligibility(value, candidate.groupKey).review || value.size.bytes === null || candidate.sizeBytes === null || !Number.isSafeInteger(candidate.sizeBytes) || candidate.sizeBytes < 0) return null;
  const delta = candidate.sizeBytes - value.size.bytes;
  return Number.isSafeInteger(delta) ? delta : null;
}
export function comparisonScoreDelta(current: number | null, candidate: number): number | null {
  if (current === null || !Number.isFinite(current) || !Number.isFinite(candidate)) return null;
  const delta = candidate - current;
  return Number.isFinite(delta) ? delta : null;
}
/** Generic release languages never prove audio/subtitle tracks; current Atmos is unknown in this DTO. */
export function unconfirmedVideoFeatures(value: VideoComparison) {
  const audio = new Set<string>(), subtitles = new Set<string>();
  for (const file of value.files) {
    if (file.audio.languageState !== "stale") for (const language of file.audio.languages) audio.add(language);
    if (file.subtitles.embeddedState !== "stale") for (const language of file.subtitles.embedded) subtitles.add(language);
    if (file.subtitles.externalState !== "stale") for (const language of file.subtitles.external) subtitles.add(language);
  }
  return { audio: [...audio].sort(), subtitles: [...subtitles].sort() };
}
