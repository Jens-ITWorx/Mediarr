import { t, type MessageKey } from "./messages.js";

const sourceKindKeys: Readonly<Record<string, MessageKey>> = {
  "indexed-release": "successMessage.label.sourceKind.indexed-release",
  "peer-search": "successMessage.label.sourceKind.peer-search",
  "extractor": "successMessage.label.sourceKind.extractor",
  "direct-media": "successMessage.label.sourceKind.direct-media"
};

export function sourceKindLabel(code: string): string {
  return Object.prototype.hasOwnProperty.call(sourceKindKeys, code) ? t(sourceKindKeys[code]!) : code;
}

const resourceKindKeys: Readonly<Record<string, MessageKey>> = {
  "movie": "successMessage.label.resourceKind.movie",
  "episode": "successMessage.label.resourceKind.episode",
  "season": "successMessage.label.resourceKind.season",
  "series": "successMessage.label.resourceKind.series",
  "album": "successMessage.label.resourceKind.album",
  "book": "successMessage.label.resourceKind.book",
  "audiobook-edition": "successMessage.label.resourceKind.audiobook-edition",
  "comic-issue": "successMessage.label.resourceKind.comic-issue",
  "comic-series": "successMessage.label.resourceKind.comic-series",
  "creator-media": "successMessage.label.resourceKind.creator-media",
  "creator": "successMessage.label.resourceKind.creator"
};

export function resourceKindLabel(code: string): string {
  return Object.prototype.hasOwnProperty.call(resourceKindKeys, code) ? t(resourceKindKeys[code]!) : code;
}

const collectionStatusKeys: Readonly<Record<string, MessageKey>> = {
  "available": "successMessage.label.collectionStatus.available",
  "would_queue": "successMessage.label.collectionStatus.would_queue",
  "blocked": "successMessage.label.collectionStatus.blocked",
  "not_monitored": "successMessage.label.collectionStatus.not_monitored",
  "not_supported": "successMessage.label.collectionStatus.not_supported"
};

export function collectionStatusLabel(code: string): string {
  return Object.prototype.hasOwnProperty.call(collectionStatusKeys, code) ? t(collectionStatusKeys[code]!) : code;
}

const audiobookBlockerKeys: Readonly<Record<string, MessageKey>> = {
"job_history_overflow": "successMessage.label.audiobookBlocker.job_history_overflow",
"job_history_ambiguous": "successMessage.label.audiobookBlocker.job_history_ambiguous",
"job_completion_uncorrelated": "successMessage.label.audiobookBlocker.job_completion_uncorrelated",
"job_scope_unknown": "successMessage.label.audiobookBlocker.job_scope_unknown",
"job_scope_ambiguous": "successMessage.label.audiobookBlocker.job_scope_ambiguous",
"job_active": "successMessage.label.audiobookBlocker.job_active",
  "read_snapshot_required": "successMessage.label.audiobookBlocker.read_snapshot_required",
  "invalid_edition": "successMessage.label.audiobookBlocker.invalid_edition",
  "edition_unavailable": "successMessage.label.audiobookBlocker.edition_unavailable",
  "edition_ambiguous": "successMessage.label.audiobookBlocker.edition_ambiguous",
  "edition_not_populated": "successMessage.label.audiobookBlocker.edition_not_populated",
  "inventory_overflow": "successMessage.label.audiobookBlocker.inventory_overflow",
  "inventory_ambiguous": "successMessage.label.audiobookBlocker.inventory_ambiguous",
  "import_evidence_overflow": "successMessage.label.audiobookBlocker.import_evidence_overflow",
  "import_unsettled": "successMessage.label.audiobookBlocker.import_unsettled",
  "import_evidence_unverified": "successMessage.label.audiobookBlocker.import_evidence_unverified",
  "import_journal_unverified": "successMessage.label.audiobookBlocker.import_journal_unverified",
  "intent_evidence_overflow": "successMessage.label.audiobookBlocker.intent_evidence_overflow",
  "intent_unsettled": "successMessage.label.audiobookBlocker.intent_unsettled",
  "intent_evidence_unverified": "successMessage.label.audiobookBlocker.intent_evidence_unverified",
  "representation_unverified": "successMessage.label.audiobookBlocker.representation_unverified",
  "representation_unsettled": "successMessage.label.audiobookBlocker.representation_unsettled",
  "parts_unsettled": "successMessage.label.audiobookBlocker.parts_unsettled",
  "assets_missing": "successMessage.label.audiobookBlocker.assets_missing",
  "evidence_overflow": "successMessage.label.audiobookBlocker.evidence_overflow",
  "grab_reconciliation_required": "successMessage.label.audiobookBlocker.grab_reconciliation_required",
  "grab_unsettled": "successMessage.label.audiobookBlocker.grab_unsettled",
  "job_without_verified_fulfillment": "successMessage.label.audiobookBlocker.job_without_verified_fulfillment"
};

export function audiobookBlockerLabel(code: string): string {
  return Object.prototype.hasOwnProperty.call(audiobookBlockerKeys, code) ? t(audiobookBlockerKeys[code]!) : code;
}


export function audioTierLabel(tier: "lossless" | "lossy"): string {
  return t(tier === "lossless" ? "successMessage.label.audioTier.lossless" : "successMessage.label.audioTier.lossy");
}
