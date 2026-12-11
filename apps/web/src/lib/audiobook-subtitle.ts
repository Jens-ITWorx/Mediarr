import { t } from "../i18n/messages.js";
export interface AudiobookSubtitleMetadata {
  editionId: string;
  workIdentityId: string;
  subtitle: string | null;
  locked: boolean;
  revision: string;
}

export interface AudiobookSubtitleAccess {
  actorId: unknown;
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  metadataReady: boolean;
  routeEditionId: string;
  detail: unknown;
  metadata: unknown;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function audiobookSubtitleSaveFailureMessage(status: number, body: unknown): string | null {
  if (!isRecord(body)) return null;
  if (status === 409 && body.code === "CONFLICT") {
    if (isRecord(body.details) && body.details.reason === "import-recovery-pending")
      return t("residual.finish_or_review_the_pending_audiobook_import_recove_ed9b3c");
    return t("residual.subtitle_or_edition_metadata_changed_no_change_was_s_a65eb2");
  }
  if (
    status === 403 &&
    typeof body.code === "string" &&
    ["FORBIDDEN", "EFFECT_DENIED"].includes(body.code)
  )
    return t("residual.current_permissions_refused_the_change_draft_retaine_9b45e4");
  return null;
}

export function validateAudiobookSubtitle(
  value: unknown
):
  | { valid: true; value: string }
  | { valid: false; reason: "type" | "blank" | "too-long" | "control" } {
  if (typeof value !== "string") return { valid: false, reason: "type" };
  if (value.length > 500) return { valid: false, reason: "too-long" };
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return { valid: false, reason: "control" };
  if (!value.trim()) return { valid: false, reason: "blank" };
  return { valid: true, value: value.trim() };
}

function isCanonicalSubtitle(value: unknown): value is string | null {
  if (value === null) return true;
  const checked = validateAudiobookSubtitle(value);
  return checked.valid && checked.value === value;
}

export function isAudiobookSubtitleMetadata(value: unknown): value is AudiobookSubtitleMetadata {
  const fields = ["editionId", "workIdentityId", "subtitle", "locked", "revision"];
  return (
    isRecord(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field)) &&
    isUuid(value.editionId) &&
    isUuid(value.workIdentityId) &&
    isCanonicalSubtitle(value.subtitle) &&
    typeof value.locked === "boolean" &&
    typeof value.revision === "string" &&
    /^[a-f0-9]{64}$/.test(value.revision)
  );
}

export function resolveAudiobookSubtitleMetadata(
  value: unknown,
  detail: unknown
): AudiobookSubtitleMetadata | null {
  if (
    !isAudiobookSubtitleMetadata(value) ||
    !isRecord(detail) ||
    !isUuid(detail.identityId) ||
    !isUuid(detail.workIdentityId) ||
    !isCanonicalSubtitle(detail.subtitle) ||
    detail.identityId !== value.editionId ||
    detail.workIdentityId !== value.workIdentityId ||
    detail.subtitle !== value.subtitle
  )
    return null;
  return { ...value };
}

export function isCurrentAudiobookSubtitleMetadata(
  value: unknown,
  detail: unknown,
  editionId: string,
  reviewed: unknown
): boolean {
  const current = resolveAudiobookSubtitleMetadata(value, detail);
  const prior = resolveAudiobookSubtitleMetadata(reviewed, detail);
  return Boolean(
    isUuid(editionId) &&
    current &&
    prior &&
    current.editionId === editionId &&
    current.editionId === prior.editionId &&
    current.workIdentityId === prior.workIdentityId &&
    current.subtitle === prior.subtitle &&
    current.locked === prior.locked &&
    current.revision === prior.revision
  );
}

export function createAudiobookSubtitleChange(
  metadata: unknown,
  input: unknown
): { subtitle: string | null } | null {
  if (!isAudiobookSubtitleMetadata(metadata)) return null;
  let subtitle: string | null;
  if (input === null) subtitle = null;
  else {
    const checked = validateAudiobookSubtitle(input);
    if (!checked.valid) return null;
    subtitle = checked.value;
  }
  return metadata.subtitle === subtitle && metadata.locked ? null : { subtitle };
}

export function audiobookSubtitleAccessMessage(
  input: AudiobookSubtitleAccess,
  reviewedActorId?: unknown
): string | null {
  if (!input.sessionReady || !isUuid(input.actorId))
    return t("editAudiobookSubtitle.currentAccountPermissionsCouldNot");
  if (!input.isAdmin) return t("editAudiobookSubtitle.administratorAccessIsRequiredTo");
  if (
    reviewedActorId !== undefined &&
    (!isUuid(reviewedActorId) || input.actorId !== reviewedActorId)
  )
    return t("residual.the_account_changed_after_review_review_this_change__5acf2b");
  if (!input.observeReady || typeof input.observe !== "boolean")
    return t("editAudiobookSubtitle.runtimeObserveStateCouldNot");
  if (input.observe) return t("editAudiobookSubtitle.observeModeIsActiveSubtitle");
  if (!input.detailReady) return t("editAudiobookSubtitle.currentAudiobookEditionDetailCould");
  const metadata = resolveAudiobookSubtitleMetadata(input.metadata, input.detail);
  if (
    !input.metadataReady ||
    !isUuid(input.routeEditionId) ||
    !metadata ||
    metadata.editionId !== input.routeEditionId
  )
    return t("residual.subtitle_metadata_is_unavailable_or_changed_refresh__a99202");
  return null;
}

export function parseAudiobookSubtitleAcknowledgement(
  value: unknown,
  reviewed: AudiobookSubtitleMetadata,
  change: { subtitle: string | null }
): AudiobookSubtitleMetadata | null {
  if (
    !isAudiobookSubtitleMetadata(value) ||
    !createAudiobookSubtitleChange(reviewed, change.subtitle) ||
    value.editionId !== reviewed.editionId ||
    value.workIdentityId !== reviewed.workIdentityId ||
    value.subtitle !== change.subtitle ||
    !value.locked ||
    value.revision === reviewed.revision
  )
    return null;
  return { ...value };
}
