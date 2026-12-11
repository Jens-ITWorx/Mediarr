import { t } from "../i18n/messages.js";
import { isPartialCalendarDate } from "@mediarr/contracts";

export interface AudiobookPublicationDateMetadata {
  editionId: string;
  workIdentityId: string;
  publicationDate: string | null;
  locked: boolean;
  revision: string;
}

export interface AudiobookPublicationDateAccess {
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

export function audiobookPublicationDateSaveFailureMessage(
  status: number,
  body: unknown
): string | null {
  if (!isRecord(body)) return null;
  if (status === 409 && body.code === "CONFLICT") {
    if (isRecord(body.details) && body.details.reason === "import-recovery-pending")
      return t("residual.finish_or_review_the_pending_audiobook_import_recove_ed9b3c");
    return t("residual.publication_date_or_edition_metadata_changed_no_chan_21ebc1");
  }
  if (
    status === 403 &&
    typeof body.code === "string" &&
    ["FORBIDDEN", "EFFECT_DENIED"].includes(body.code)
  )
    return t("residual.current_permissions_refused_the_change_draft_retaine_9b45e4");
  return null;
}

export function validateAudiobookPublicationDate(
  value: unknown
): { valid: true; value: string } | { valid: false; reason: "format" } {
  return isPartialCalendarDate(value) ? { valid: true, value } : { valid: false, reason: "format" };
}

export function isStoredAudiobookPublicationDate(value: unknown): value is string | null {
  return (
    value === null || (typeof value === "string" && new TextEncoder().encode(value).length <= 8192)
  );
}

export function isAudiobookPublicationDateMetadata(
  value: unknown
): value is AudiobookPublicationDateMetadata {
  const fields = ["editionId", "workIdentityId", "publicationDate", "locked", "revision"];
  return (
    isRecord(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field)) &&
    isUuid(value.editionId) &&
    isUuid(value.workIdentityId) &&
    isStoredAudiobookPublicationDate(value.publicationDate) &&
    typeof value.locked === "boolean" &&
    typeof value.revision === "string" &&
    /^[a-f0-9]{64}$/.test(value.revision)
  );
}

export function resolveAudiobookPublicationDateMetadata(
  value: unknown,
  detail: unknown
): AudiobookPublicationDateMetadata | null {
  if (
    !isAudiobookPublicationDateMetadata(value) ||
    !isRecord(detail) ||
    !isUuid(detail.identityId) ||
    !isUuid(detail.workIdentityId) ||
    !isStoredAudiobookPublicationDate(detail.publicationDate) ||
    detail.identityId !== value.editionId ||
    detail.workIdentityId !== value.workIdentityId ||
    detail.publicationDate !== value.publicationDate
  )
    return null;
  return { ...value };
}

export function isCurrentAudiobookPublicationDateMetadata(
  value: unknown,
  detail: unknown,
  editionId: string,
  reviewed: unknown
): boolean {
  const current = resolveAudiobookPublicationDateMetadata(value, detail);
  const prior = resolveAudiobookPublicationDateMetadata(reviewed, detail);
  return Boolean(
    isUuid(editionId) &&
    current &&
    prior &&
    current.editionId === editionId &&
    current.editionId === prior.editionId &&
    current.workIdentityId === prior.workIdentityId &&
    current.publicationDate === prior.publicationDate &&
    current.locked === prior.locked &&
    current.revision === prior.revision
  );
}

export function createAudiobookPublicationDateChange(
  metadata: unknown,
  input: unknown
): { publicationDate: string | null } | null {
  if (!isAudiobookPublicationDateMetadata(metadata)) return null;
  let publicationDate: string | null;
  if (input === null) publicationDate = null;
  else {
    const checked = validateAudiobookPublicationDate(input);
    if (!checked.valid) return null;
    publicationDate = checked.value;
  }
  return metadata.publicationDate === publicationDate && metadata.locked
    ? null
    : { publicationDate };
}

export function audiobookPublicationDateAccessMessage(
  input: AudiobookPublicationDateAccess,
  reviewedActorId?: unknown
): string | null {
  if (!input.sessionReady || !isUuid(input.actorId))
    return t("editAudiobookSubtitle.currentAccountPermissionsCouldNot");
  if (!input.isAdmin) return t("editAudiobookPublicationDate.administratorAccessIsRequiredTo");
  if (
    reviewedActorId !== undefined &&
    (!isUuid(reviewedActorId) || input.actorId !== reviewedActorId)
  )
    return t("residual.the_account_changed_after_review_review_this_change__5acf2b");
  if (!input.observeReady || typeof input.observe !== "boolean")
    return t("editAudiobookSubtitle.runtimeObserveStateCouldNot");
  if (input.observe) return t("editAudiobookPublicationDate.observeModeIsActivePublication");
  if (!input.detailReady) return t("editAudiobookSubtitle.currentAudiobookEditionDetailCould");
  const metadata = resolveAudiobookPublicationDateMetadata(input.metadata, input.detail);
  if (
    !input.metadataReady ||
    !isUuid(input.routeEditionId) ||
    !metadata ||
    metadata.editionId !== input.routeEditionId
  )
    return t("residual.publication_date_metadata_is_unavailable_or_changed__f173c8");
  return null;
}

export function parseAudiobookPublicationDateAcknowledgement(
  value: unknown,
  reviewed: AudiobookPublicationDateMetadata,
  change: { publicationDate: string | null }
): AudiobookPublicationDateMetadata | null {
  if (
    !isAudiobookPublicationDateMetadata(value) ||
    !createAudiobookPublicationDateChange(reviewed, change.publicationDate) ||
    value.editionId !== reviewed.editionId ||
    value.workIdentityId !== reviewed.workIdentityId ||
    value.publicationDate !== change.publicationDate ||
    !value.locked ||
    value.revision === reviewed.revision
  )
    return null;
  return { ...value };
}
