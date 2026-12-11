import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { isSuccessMessageKey, successDescriptor, type SuccessMessageKey } from "@mediarr/contracts/success-messages";
import { isVerifiedAudioIdentity } from "@mediarr/storage";

type PresentationField = "labelMessage" | "descriptionMessage" | "titleMessage";
export type IntegrityPresentation = Partial<Record<PresentationField, ApiMessageDescriptor>>;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length <= 4096;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
// Older reviewed FLAC plans did not persist a separate codec in their public summary.
const podcastAudio = (summary: Record<string, unknown>) =>
  isVerifiedAudioIdentity({ container: summary.format, codec: summary.codec ?? (summary.format === "flac" ? "flac" : undefined) });
function add(out: IntegrityPresentation, field: PresentationField, key: SuccessMessageKey, params: Record<string, string> = {}) {
  const descriptor = successDescriptor(key, params);
  if (descriptor) out[field] = descriptor;
}

/** Only known built-in class identities carry authored presentation; custom definitions stay opaque. */
export function integrityClassPresentation(id: string): IntegrityPresentation {
  const out: IntegrityPresentation = {};
  const keys = {
    "stale-record.forget-absent-unreferenced": ["successMessage.integrity.staleRecord.label", "successMessage.integrity.staleRecord.description"],
    "corruption.audiobook-part-recycle": ["successMessage.integrity.audiobookCorruption.label", "successMessage.integrity.audiobookCorruption.description"],
    "corruption.podcast-recycle": ["successMessage.integrity.podcastCorruption.label", "successMessage.integrity.podcastCorruption.description"],
    "corruption.music-rendition-recycle": ["successMessage.integrity.musicCorruption.label", "successMessage.integrity.musicCorruption.description"],
    "corruption.recycle": ["successMessage.integrity.corruption.label", "successMessage.integrity.corruption.description"],
    "media-server.not-listed": ["successMessage.integrity.mediaServer.label", "successMessage.integrity.mediaServer.description"],
    "case-fold-collision.review": ["successMessage.integrity.collision.label", "successMessage.integrity.collision.description"],
  } as const;
  const pair = Object.prototype.hasOwnProperty.call(keys, id) ? keys[id as keyof typeof keys] : undefined;
  if (pair) { add(out, "labelMessage", pair[0]); add(out, "descriptionMessage", pair[1]); }
  return out;
}

/** Read only already-public summary fields; private step params, DB access and authority are excluded. */
export function integrityPlanPresentation(id: string, summary: Record<string, unknown>): IntegrityPresentation {
  const out: IntegrityPresentation = {};
  if (!record(summary)) return out;
  if (id === "corruption.audiobook-part-recycle" && summary.domain === "audiobook" && podcastAudio(summary) && summary.monitoringPreserved === true && summary.attachmentPreserved === true && count(summary.partNumber) && text(summary.workTitle))
    add(out, "titleMessage", "successMessage.integrity.audiobookCorruption.title", { apiValue0: String(summary.partNumber), apiValue1: summary.workTitle });
  if (id === "corruption.music-rendition-recycle" && summary.domain === "music" && podcastAudio(summary) && summary.monitoringPreserved === true && summary.healthyTracksPreserved === true && text(summary.trackTitle) && text(summary.artistName) && text(summary.albumTitle) && text(summary.slotKey))
    add(out, "titleMessage", "successMessage.integrity.musicCorruption.title", { apiValue0: summary.trackTitle, apiValue1: summary.artistName, apiValue2: summary.albumTitle, apiValue3: summary.slotKey });
  if (id === "stale-record.forget-absent-unreferenced" && summary.mediaBytesMutated === false && summary.recoveryEvidenceRetained === true && text(summary.file))
    add(out, "titleMessage", "successMessage.integrity.staleRecord.title", { apiValue0: summary.file });
  if (id === "corruption.podcast-recycle" && summary.domain === "podcast" && podcastAudio(summary) && summary.monitoringPreserved === true && summary.attachmentPreserved === true && text(summary.episodeTitle))
    add(out, "titleMessage", "successMessage.integrity.podcastCorruption.title", { apiValue0: summary.episodeTitle });
  if (id === "corruption.recycle" && text(summary.owner))
    add(out, "titleMessage", "successMessage.integrity.corruption.title", { apiValue0: summary.owner });
  if (id === "media-server.not-listed" && count(summary.fileCount) && record(summary.integration) && text(summary.integration.name))
    add(out, "titleMessage", summary.fileCount === 1 ? "successMessage.integrity.mediaServer.titleOne" : "successMessage.integrity.mediaServer.titleMany",
      { apiValue0: String(summary.fileCount), apiValue1: summary.integration.name });
  if (id === "case-fold-collision.review" && Array.isArray(summary.paths) && summary.paths.length === 2 && summary.paths.every(text))
    add(out, "titleMessage", "successMessage.integrity.collision.title", { apiValue0: summary.paths[0]!, apiValue1: summary.paths[1]! });
  return out;
}

export function integrityStepPresentation(id: string, summary: Record<string, unknown>, kind: string, preconditions: Record<string, unknown>): IntegrityPresentation {
  const out: IntegrityPresentation = {};
  if (!record(summary) || !record(preconditions)) return out;
  if (id === "corruption.audiobook-part-recycle" && summary.domain === "audiobook" && podcastAudio(summary) && summary.monitoringPreserved === true && summary.attachmentPreserved === true) {
    if (kind === "recycle-audiobook-corruption") add(out, "descriptionMessage", "successMessage.integrity.audiobookCorruption.recycleStep");
    if (kind === "reopen-audiobook-part") add(out, "descriptionMessage", "successMessage.integrity.audiobookCorruption.reopenStep");
  }
  if (id === "corruption.music-rendition-recycle" && summary.domain === "music" && podcastAudio(summary) && summary.monitoringPreserved === true && summary.healthyTracksPreserved === true) {
    if (kind === "recycle-music-corruption") add(out, "descriptionMessage", "successMessage.integrity.musicCorruption.recycleStep");
    if (kind === "reopen-music-rendition-track") add(out, "descriptionMessage", "successMessage.integrity.musicCorruption.reopenStep");
  }
  if (id === "stale-record.forget-absent-unreferenced" && kind === "archive-absent-record" && summary.mediaBytesMutated === false && summary.recoveryEvidenceRetained === true)
    add(out, "descriptionMessage", "successMessage.integrity.staleRecord.step");
  if (id === "corruption.podcast-recycle" && summary.domain === "podcast" && podcastAudio(summary) && summary.monitoringPreserved === true && summary.attachmentPreserved === true) {
    if (kind === "recycle-podcast-corruption") add(out, "descriptionMessage", "successMessage.integrity.podcastCorruption.recycleStep");
    if (kind === "rewant-podcast-gap") add(out, "descriptionMessage", "successMessage.integrity.podcastCorruption.rewantStep");
  }
  if (id === "corruption.recycle" && kind === "recycle-corrupt-file" && text(preconditions.relativePath) && count(summary.recycleRetentionDays) && text(summary.owner))
    add(out, "descriptionMessage", "successMessage.integrity.corruption.step", { apiValue0: preconditions.relativePath,
      apiValue1: String(summary.recycleRetentionDays), apiValue2: summary.owner });
  if (id === "media-server.not-listed" && kind === "queue-media-server-rescan" && count(summary.fileCount) && record(summary.integration) && text(summary.integration.name) && text(summary.integration.kind))
    add(out, "descriptionMessage", summary.fileCount === 1 ? "successMessage.integrity.mediaServer.stepOne" : "successMessage.integrity.mediaServer.stepMany",
      { apiValue0: summary.integration.name, apiValue1: summary.integration.kind, apiValue2: String(summary.fileCount) });
  if (id === "case-fold-collision.review" && kind === "open-review-item" && Array.isArray(summary.paths) && summary.paths.length === 2 && summary.paths.every(text))
    add(out, "descriptionMessage", "successMessage.integrity.collision.step", { apiValue0: summary.paths[0]!, apiValue1: summary.paths[1]! });
  return out;
}

/** A known domain code selects its authored label; custom plugin domains remain unchanged. */
export function integrityFindingDetailMessage(domain: string | null): ApiMessageDescriptor | undefined {
  const key = `successMessage.integrity.library.${domain || "generic"}`;
  return isSuccessMessageKey(key) ? successDescriptor(key) : undefined;
}
