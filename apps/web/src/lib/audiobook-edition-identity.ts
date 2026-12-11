import { t } from "../i18n/messages.js";
import {
  AUDIOBOOK_IDENTITY_FIELDS,
  audiobookIdentityBytes,
  parseAudiobookEditionIdentityChanges,
  type AudiobookEditionIdentityChanges,
} from "@mediarr/contracts";
export type { AudiobookEditionIdentityChanges } from "@mediarr/contracts";
export interface AudiobookEditionIdentityMetadata {
  editionId: string;
  workIdentityId: string;
  narrators: string[];
  language: string | null;
  abridged: boolean | null;
  locks: { narrators: boolean; language: boolean; abridged: boolean };
  revision: string;
}
export interface AudiobookIdentityDraft {
  narrators: string[];
  language: string;
  clearLanguage: boolean;
  abridged: "unknown" | "unabridged" | "abridged";
}
export const emptyAudiobookIdentityDraft = (): AudiobookIdentityDraft => ({
  narrators: [],
  language: "",
  clearLanguage: true,
  abridged: "unknown",
});
export type AudiobookIdentityIntent = Record<(typeof AUDIOBOOK_IDENTITY_FIELDS)[number], boolean>;
export const noAudiobookIdentityIntent = (): AudiobookIdentityIntent => ({
  narrators: false,
  language: false,
  abridged: false,
});
export const audiobookIdentityDraft = (
  s: AudiobookEditionIdentityMetadata
): AudiobookIdentityDraft => ({
  narrators: [...s.narrators],
  language: s.language ?? "",
  clearLanguage: s.language === null,
  abridged: s.abridged === null ? "unknown" : s.abridged ? "abridged" : "unabridged",
});
export function audiobookIdentityDraftChanges(
  draft: AudiobookIdentityDraft,
  intent: AudiobookIdentityIntent = { narrators: true, language: true, abridged: true }
) {
  return parseAudiobookEditionIdentityChanges({
    ...(intent.narrators ? { narrators: draft.narrators } : {}),
    ...(intent.language ? { language: draft.clearLanguage ? null : draft.language } : {}),
    ...(intent.abridged
      ? { abridged: draft.abridged === "unknown" ? null : draft.abridged === "abridged" }
      : {}),
  });
}
const uuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
  record(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
export function isStoredAudiobookEditionIdentity(
  v: unknown
): v is Pick<AudiobookEditionIdentityMetadata, "narrators" | "language" | "abridged"> {
  return (
    record(v) &&
    Array.isArray(v.narrators) &&
    v.narrators.length <= 128 &&
    v.narrators.every((n) => typeof n === "string" && audiobookIdentityBytes(n) <= 4096) &&
    v.narrators.reduce((total: number, n: string) => total + audiobookIdentityBytes(n), 0) <=
      32768 &&
    (v.language === null ||
      (typeof v.language === "string" && audiobookIdentityBytes(v.language) <= 8192)) &&
    (v.abridged === null || typeof v.abridged === "boolean")
  );
}
export function audiobookEditionIdentityFromDetail(detail: unknown) {
  if (!record(detail) || ![null, 0, 1].includes(detail.abridged as number | null)) return null;
  const value = { ...detail, abridged: detail.abridged === null ? null : detail.abridged === 1 };
  return isStoredAudiobookEditionIdentity(value) ? value : null;
}
export function isAudiobookEditionIdentityMetadata(
  v: unknown
): v is AudiobookEditionIdentityMetadata {
  if (
    !exact(v, [
      "editionId",
      "workIdentityId",
      "narrators",
      "language",
      "abridged",
      "locks",
      "revision",
    ])
  )
    return false;
  const locks = v.locks;
  return (
    uuid(v.editionId) &&
    uuid(v.workIdentityId) &&
    exact(locks, AUDIOBOOK_IDENTITY_FIELDS) &&
    AUDIOBOOK_IDENTITY_FIELDS.every((field) => typeof locks[field] === "boolean") &&
    typeof v.revision === "string" &&
    /^[a-f0-9]{64}$/.test(v.revision) &&
    isStoredAudiobookEditionIdentity(v)
  );
}
const sameValues = (
  a: Pick<AudiobookEditionIdentityMetadata, "narrators" | "language" | "abridged">,
  b: Pick<AudiobookEditionIdentityMetadata, "narrators" | "language" | "abridged">
) =>
  JSON.stringify(a.narrators) === JSON.stringify(b.narrators) &&
  a.language === b.language &&
  a.abridged === b.abridged;
export function resolveAudiobookEditionIdentityMetadata(
  value: unknown,
  detail: unknown
): AudiobookEditionIdentityMetadata | null {
  const current = audiobookEditionIdentityFromDetail(detail);
  if (
    !isAudiobookEditionIdentityMetadata(value) ||
    !record(detail) ||
    !current ||
    detail.identityId !== value.editionId ||
    detail.workIdentityId !== value.workIdentityId ||
    !sameValues(value, current)
  )
    return null;
  return { ...value, narrators: [...value.narrators], locks: { ...value.locks } };
}
export function isCurrentAudiobookEditionIdentityMetadata(
  value: unknown,
  detail: unknown,
  editionId: string,
  reviewed: unknown
) {
  const a = resolveAudiobookEditionIdentityMetadata(value, detail),
    b = resolveAudiobookEditionIdentityMetadata(reviewed, detail);
  return (
    !!a &&
    !!b &&
    uuid(editionId) &&
    a.editionId === editionId &&
    a.revision === b.revision &&
    AUDIOBOOK_IDENTITY_FIELDS.every((field) => a.locks[field] === b.locks[field])
  );
}
export function createAudiobookEditionIdentityChange(
  metadata: unknown,
  input: unknown
): AudiobookEditionIdentityChanges | null {
  const changes = parseAudiobookEditionIdentityChanges(input);
  if (!isAudiobookEditionIdentityMetadata(metadata) || !changes) return null;
  return AUDIOBOOK_IDENTITY_FIELDS.some(
    (field) =>
      Object.hasOwn(changes, field) &&
      (JSON.stringify(changes[field]) !== JSON.stringify(metadata[field]) || !metadata.locks[field])
  )
    ? changes
    : null;
}
export function parseAudiobookEditionIdentityAcknowledgement(
  value: unknown,
  reviewed: AudiobookEditionIdentityMetadata,
  changes: AudiobookEditionIdentityChanges
) {
  if (
    !isAudiobookEditionIdentityMetadata(value) ||
    !createAudiobookEditionIdentityChange(reviewed, changes) ||
    value.editionId !== reviewed.editionId ||
    value.workIdentityId !== reviewed.workIdentityId ||
    value.revision === reviewed.revision ||
    !sameValues(value, { ...reviewed, ...changes }) ||
    !AUDIOBOOK_IDENTITY_FIELDS.every(
      (field) => value.locks[field] === (reviewed.locks[field] || Object.hasOwn(changes, field))
    )
  )
    return null;
  return { ...value, narrators: [...value.narrators], locks: { ...value.locks } };
}
export function audiobookEditionIdentityAccessMessage(
  input: {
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
  },
  reviewedActorId?: unknown
): string | null {
  if (!input.sessionReady || !uuid(input.actorId))
    return t("editAudiobookSubtitle.currentAccountPermissionsCouldNot");
  if (!input.isAdmin) return t("residual.administrator_access_is_required_to_edit_edition_ide_44dd2f");
  if (reviewedActorId !== undefined && input.actorId !== reviewedActorId)
    return t("residual.the_account_changed_after_review_review_this_change__5acf2b");
  if (!input.observeReady || typeof input.observe !== "boolean")
    return t("editAudiobookSubtitle.runtimeObserveStateCouldNot");
  if (input.observe) return t("editAudiobookEditionIdentity.observeModeIsActiveEdition");
  const current = resolveAudiobookEditionIdentityMetadata(input.metadata, input.detail);
  if (
    !input.detailReady ||
    !input.metadataReady ||
    !current ||
    current.editionId !== input.routeEditionId
  )
    return t("residual.edition_identity_metadata_is_unavailable_or_changed__0de93e");
  return null;
}
export function audiobookEditionIdentitySaveFailureMessage(
  status: number,
  body: unknown
): string | null {
  if (!record(body)) return null;
  if (status === 409 && body.code === "CONFLICT") {
    const reason = record(body.details) ? body.details.reason : null;
    if (reason === "duplicate-edition")
      return t("residual.another_edition_shares_this_identity_no_merge_was_pe_e8cec4");
    if (reason === "import-recovery-pending")
      return t("residual.finish_or_review_the_pending_audiobook_import_recove_ed9b3c");
    return t("residual.edition_identity_metadata_changed_no_change_was_save_20fce0");
  }
  if (status === 403 && ["FORBIDDEN", "EFFECT_DENIED"].includes(String(body.code)))
    return t("residual.current_permissions_refused_the_change_draft_retaine_9b45e4");
  return null;
}
export function describeAudiobookEditionIdentity(value: {
  narrators?: string[];
  language?: string | null;
  abridged?: boolean | null;
}) {
  const parts: string[] = [];
  if (Object.hasOwn(value, "narrators"))
    parts.push(t("residual.narrators_value0_f1410e", { value0: value.narrators?.join("; ") || t("editAudiobookSubtitle.notReported") }));
  if (Object.hasOwn(value, "language")) parts.push(t("residual.language_value0_487273", { value0: value.language ?? t("seriesPage.unknown") }));
  if (Object.hasOwn(value, "abridged"))
    parts.push(
      t("residual.abridgement_value0_6c9e44", { value0: value.abridged === null ? t("seriesPage.unknown") : value.abridged ? t("audiobookEditionIdentityInputs.abridged") : t("audiobookEditionIdentityInputs.unabridged") })
    );
  return parts.join(" / ");
}
