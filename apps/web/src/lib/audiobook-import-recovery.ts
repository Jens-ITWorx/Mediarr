import { t } from "../i18n/messages.js";
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const JOURNAL_STATUSES = new Set([
  "planned",
  "executing",
  "completed",
  "failed",
  "needs_review",
  "cancelled",
  "invalidated",
]);

interface AudiobookImportFulfillmentBase {
  planId: string;
  status: "pending" | "completed";
  journalStatus: string;
  createdAt: string;
  completedAt: string | null;
  representationId: string | null;
  partCount: number;
  files: string[];
}

export interface AudiobookGeneratedRecoveryState {
  sourceRepresentationId: string;
  sourceRepresentation: "present" | "absent" | "unavailable";
  sourcePolicy: "retain" | "recycle";
  sourceCount: number;
  notRecordedCount: number;
  plannedCount: number;
  recycledCount: number;
  restoredCount: number;
  purgedCount: number;
  uncertainCount: number;
  revision: string;
}

export type AudiobookImportFulfillment = AudiobookImportFulfillmentBase &
  (
    | { purpose?: never; generation?: never }
    | { purpose: "generated-m4b"; generation: AudiobookGeneratedRecoveryState }
  );

export interface AudiobookRecoveryReviewOnlyRecord {
  planId: string | null;
  reason: "unavailable-evidence" | "unsupported-purpose" | "evidence-budget-exceeded";
}

export interface AudiobookImportRecoveryList {
  fulfillments: AudiobookImportFulfillment[];
  reviewOnlyRecords: AudiobookRecoveryReviewOnlyRecord[];
  truncated: boolean;
}

export interface AudiobookImportRecoveryAccess {
  actorId?: unknown;
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  routeEditionId: unknown;
  editionIdentityId: unknown;
}

export interface AudiobookImportRecoveryAcknowledgement {
  purpose?: "generated-m4b";
  representationId: string;
  chapterCount: number;
  files: string[];
}

export function audiobookChapterRecoveryMessage(details: unknown): string | null {
  if (!isRecord(details) || details.reason !== "chapter-timeline-conflict") return null;
  const duration = details.totalDurationSeconds;
  const indexes = details.chapterIndexes;
  if (
    (duration !== null &&
      (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0)) ||
    !Array.isArray(indexes) ||
    indexes.length < 1 ||
    indexes.length > 20 ||
    !indexes.every(Number.isSafeInteger) ||
    new Set(indexes).size !== indexes.length
  )
    return null;
  const timeline =
    duration === null ? t("residual.the_current_timeline_7a962c") : t("residual.the_measured_value0_second_timeline_b8bbe7", { value0: duration });
  return t("residual.the_chapters_conflict_with_value0_correct_the_chapte_410cb1", { value0: timeline });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

export function isAudiobookImportUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

const isUuid = isAudiobookImportUuid;

function isBasename(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value !== "." &&
    value !== ".." &&
    !/[\\/\u0000-\u001f\u007f-\u009f]/.test(value)
  );
}

function basename(value: string): string {
  return value.replace(/\\/g, "/").split("/").at(-1) ?? "";
}

const GENERATION_FIELDS = [
  "sourceRepresentationId",
  "sourceRepresentation",
  "sourcePolicy",
  "sourceCount",
  "notRecordedCount",
  "plannedCount",
  "recycledCount",
  "restoredCount",
  "purgedCount",
  "uncertainCount",
  "revision",
] as const;
const GENERATION_KEYS = [...GENERATION_FIELDS].sort().join(",");
const SOURCE_COUNT_KEYS = [
  "notRecordedCount",
  "plannedCount",
  "recycledCount",
  "restoredCount",
  "purgedCount",
  "uncertainCount",
] as const;

function isGeneratedState(value: unknown): value is AudiobookGeneratedRecoveryState {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== GENERATION_KEYS) return false;
  const count = value.sourceCount;
  return (
    isUuid(value.sourceRepresentationId) &&
    ["present", "absent", "unavailable"].includes(value.sourceRepresentation as string) &&
    ["retain", "recycle"].includes(value.sourcePolicy as string) &&
    typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count >= 1 &&
    count <= 4096 &&
    SOURCE_COUNT_KEYS.every(
      (key) =>
        typeof value[key] === "number" &&
        Number.isSafeInteger(value[key]) &&
        value[key] >= 0 &&
        value[key] <= count
    ) &&
    SOURCE_COUNT_KEYS.reduce((sum, key) => sum + (value[key] as number), 0) === count &&
    typeof value.revision === "string" &&
    /^[a-f0-9]{64}$/.test(value.revision)
  );
}

function isFulfillment(value: unknown): value is AudiobookImportFulfillment {
  if (!isRecord(value)) return false;
  const status = value.status;
  const representationId = value.representationId;
  const files = value.files;
  if (
    !isUuid(value.planId) ||
    (status !== "pending" && status !== "completed") ||
    typeof value.journalStatus !== "string" ||
    !JOURNAL_STATUSES.has(value.journalStatus) ||
    !isTimestamp(value.createdAt) ||
    (value.completedAt !== null && !isTimestamp(value.completedAt)) ||
    !Number.isSafeInteger(value.partCount) ||
    (value.partCount as number) < 1 ||
    !Array.isArray(files) ||
    files.length !== value.partCount ||
    !files.every(isBasename) ||
    new Set(files).size !== files.length
  ) {
    return false;
  }

  if (Object.hasOwn(value, "purpose")) {
    if (
      value.purpose !== "generated-m4b" ||
      !isGeneratedState(value.generation) ||
      value.partCount !== 1 ||
      !/\.m4b$/i.test(files[0] as string)
    )
      return false;
  } else if (Object.hasOwn(value, "generation")) return false;

  if (status === "pending") {
    return representationId === null && value.completedAt === null;
  }
  return (
    value.journalStatus === "completed" &&
    isTimestamp(value.completedAt) &&
    isUuid(representationId)
  );
}

function isReviewOnlyRecord(value: unknown): value is AudiobookRecoveryReviewOnlyRecord {
  return (
    isRecord(value) &&
    Object.keys(value).sort().join(",") === "planId,reason" &&
    (value.planId === null || isUuid(value.planId)) &&
    ["unavailable-evidence", "unsupported-purpose", "evidence-budget-exceeded"].includes(
      value.reason as string
    )
  );
}

export function parseAudiobookImportRecoveryList(value: unknown): AudiobookImportRecoveryList {
  if (!isRecord(value) || !Array.isArray(value.fulfillments)) {
    throw new Error(t("residual.the_server_returned_an_invalid_audiobook_import_reco_9956cf"));
  }
  const rows = value.fulfillments;
  const reviewOnly = Object.hasOwn(value, "reviewOnlyRecords") ? value.reviewOnlyRecords : [];
  const truncated = Object.hasOwn(value, "truncated") ? value.truncated : false;
  if (
    !Array.isArray(reviewOnly) ||
    typeof truncated !== "boolean" ||
    rows.length + reviewOnly.length > 50 ||
    !rows.every(isFulfillment) ||
    !reviewOnly.every(isReviewOnlyRecord)
  ) {
    throw new Error(t("residual.the_server_returned_an_invalid_audiobook_import_reco_9956cf"));
  }
  const ids = [
    ...rows.map((row) => row.planId),
    ...reviewOnly.map((row) => row.planId).filter((id) => id !== null),
  ];
  if (new Set(ids).size !== ids.length)
    throw new Error(t("residual.the_server_returned_an_invalid_audiobook_import_reco_9956cf"));
  return {
    fulfillments: rows.map((row) => ({
      planId: row.planId,
      status: row.status,
      journalStatus: row.journalStatus,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
      representationId: row.representationId,
      partCount: row.partCount,
      files: [...row.files],
      ...(row.purpose === "generated-m4b"
        ? { purpose: row.purpose, generation: { ...row.generation } }
        : {}),
    })) as AudiobookImportFulfillment[],
    reviewOnlyRecords: reviewOnly.map((row) => ({
      planId: row.planId,
      reason: row.reason,
    })),
    truncated,
  };
}

export function parseAudiobookImportFulfillments(value: unknown): AudiobookImportFulfillment[] {
  return parseAudiobookImportRecoveryList(value).fulfillments;
}

export function isAudiobookImportFulfillmentRecoverable(
  fulfillment: AudiobookImportFulfillment
): boolean {
  return (
    isFulfillment(fulfillment) &&
    fulfillment.status === "pending" &&
    fulfillment.journalStatus === "completed"
  );
}

export function audiobookImportRecoveryAccessMessage(
  access: AudiobookImportRecoveryAccess,
  scope?: { editionId: unknown; actorId: unknown }
): string | null {
  if (!access.sessionReady)
    return t("residual.account_permissions_could_not_be_verified_recovery_i_0e8b6b");
  if (!access.isAdmin) return t("residual.administrator_access_is_required_to_finish_import_me_b6bc85");
  if (!access.observeReady || typeof access.observe !== "boolean") {
    return t("residual.runtime_observe_state_could_not_be_verified_recovery_659f98");
  }
  if (access.observe) return t("residual.observe_mode_is_active_import_metadata_recovery_is_r_b0cb13");
  if (
    !access.detailReady ||
    !isUuid(access.routeEditionId) ||
    !isUuid(access.editionIdentityId) ||
    access.routeEditionId !== access.editionIdentityId
  ) {
    return t("residual.audiobook_detail_is_stale_or_belongs_to_a_different__cd584b");
  }
  if (
    scope &&
    (!isUuid(scope.editionId) ||
      !isUuid(scope.actorId) ||
      !isUuid(access.actorId) ||
      access.actorId !== scope.actorId ||
      access.routeEditionId !== scope.editionId ||
      access.editionIdentityId !== scope.editionId)
  ) {
    return t("residual.the_account_or_edition_changed_after_review_refresh__7838f2");
  }
  return null;
}

export function sameAudiobookImportFulfillmentSnapshot(
  first: AudiobookImportFulfillment,
  second: AudiobookImportFulfillment
): boolean {
  return (
    isFulfillment(first) &&
    isFulfillment(second) &&
    first.purpose === second.purpose &&
    (first.purpose !== "generated-m4b" ||
      (second.purpose === "generated-m4b" &&
        GENERATION_FIELDS.every((key) => first.generation[key] === second.generation[key]))) &&
    first.planId === second.planId &&
    first.status === second.status &&
    first.journalStatus === second.journalStatus &&
    first.createdAt === second.createdAt &&
    first.completedAt === second.completedAt &&
    first.representationId === second.representationId &&
    first.partCount === second.partCount &&
    first.files.length === second.files.length &&
    first.files.every((file, index) => file === second.files[index])
  );
}

export function parseAudiobookImportRecoveryAcknowledgement(
  value: unknown,
  reviewed: AudiobookImportFulfillment
): AudiobookImportRecoveryAcknowledgement | null {
  if (!isRecord(value) || !isFulfillment(reviewed)) return null;
  const keys = Object.keys(value).sort();
  const generated = reviewed.purpose === "generated-m4b";
  if (
    keys.join(",") !==
      (generated
        ? "chapterCount,files,purpose,representationId"
        : "chapterCount,files,representationId") ||
    (generated && value.purpose !== "generated-m4b")
  )
    return null;
  if (
    !isUuid(value.representationId) ||
    !Number.isSafeInteger(value.chapterCount) ||
    (value.chapterCount as number) < 0 ||
    !Array.isArray(value.files) ||
    value.files.length !== reviewed.files.length ||
    !value.files.every(
      (file, index) =>
        typeof file === "string" &&
        file.trim().length > 0 &&
        !/[\u0000-\u001f\u007f-\u009f]/.test(file) &&
        basename(file) === reviewed.files[index]
    )
  ) {
    return null;
  }
  return {
    ...(generated ? { purpose: "generated-m4b" as const } : {}),
    representationId: value.representationId,
    chapterCount: value.chapterCount as number,
    files: value.files as string[],
  };
}
