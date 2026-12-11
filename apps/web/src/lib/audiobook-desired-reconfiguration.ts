import { applicationDisplayMessage } from "../i18n/application-message.js";
import { t } from "../i18n/messages.js";
import {
  AudiobookDesiredReconfigurationReviewSchema,
  AudiobookDesiredReconfigurationWriteSchema,
  sessionResponseSchema,
  type AudiobookDesiredReconfigurationReview,
  type AudiobookDesiredReconfigurationWrite,
} from "@mediarr/contracts";
import { API_V1 } from "@mediarr/contracts";
import {
  audiobookDesiredSettingsQuery,
  assertAudiobookDesiredReviewMatches,
  parseAudiobookDesiredAcknowledgement,
  parseAudiobookDesiredSettingsReview,
  type AudiobookDesiredSettingsSelection,
} from "./audiobook-desired-settings.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export type AudiobookDesiredReconfigurationSelection = AudiobookDesiredSettingsSelection;
export type { AudiobookDesiredReconfigurationReview };

export function audiobookDesiredReconfigurationActor(value: unknown, now = Date.now()): string {
  const session = sessionResponseSchema.parse(value);
  if (
    session.user.role !== "admin" ||
    session.mfaEnrollmentRequired ||
    !Number.isFinite(Date.parse(session.expiresAt)) ||
    Date.parse(session.expiresAt) <= now
  )
    throw new Error(t("residual.current_administrator_access_is_required_4a7e52"));
  return JSON.stringify([
    session.user.id,
    session.user.role,
    session.expiresAt,
    session.mfaRequired,
    session.mfaVerifiedAt,
    session.stepUpExpiresAt,
    session.mfaPolicy,
  ]);
}

export function audiobookDesiredReconfigurationPath(editionId: string): string {
  if (!uuid.test(editionId)) throw new Error(t("residual.invalid_audiobook_edition_identity_b45a61"));
  return `/audiobooks/${editionId}/desired-reconfiguration`;
}

export function audiobookDesiredReconfigurationQuery(
  selection: AudiobookDesiredReconfigurationSelection
): string {
  return audiobookDesiredSettingsQuery(selection);
}

export async function getAudiobookDesiredReconfiguration(
  editionId: string,
  selection: AudiobookDesiredReconfigurationSelection
): Promise<AudiobookDesiredReconfigurationReview> {
  const response = await fetch(
    `${API_V1}${audiobookDesiredReconfigurationPath(editionId)}${audiobookDesiredReconfigurationQuery(selection)}`,
    { credentials: "same-origin", cache: "no-store" }
  );
  if (response.status !== 200)
    throw new Error(t("residual.audio_wishes_could_not_be_reviewed_http_value0_a06db8", { value0: response.status }));
  return parseAudiobookDesiredReconfigurationReview(await response.json(), editionId, selection);
}

export function parseAudiobookDesiredReconfigurationReview(
  value: unknown,
  editionId: string,
  selection: AudiobookDesiredReconfigurationSelection
): AudiobookDesiredReconfigurationReview {
  const parsed = AudiobookDesiredReconfigurationReviewSchema.safeParse(value);
  if (
    !uuid.test(editionId) ||
    !parsed.success ||
    parsed.data.settings.editionId !== editionId ||
    parsed.data.settings.editable ||
    !parsed.data.readiness.populated ||
    (parsed.data.canSave &&
      (!parsed.data.readiness.editable ||
        parsed.data.readiness.blockers.length > 0 ||
        parsed.data.reason !== null)) ||
    (!parsed.data.canSave && parsed.data.reason === null)
  )
    throw new Error(t("residual.populated_audiobook_wishes_could_not_be_verified_rev_20ee3d"));
  const settings = parseAudiobookDesiredSettingsReview(parsed.data.settings, editionId);
  assertAudiobookDesiredReviewMatches(settings, settings.snapshot, selection);
  return { ...parsed.data, settings };
}

export function assertAudiobookDesiredReconfigurationMatches(
  reviewed: AudiobookDesiredReconfigurationReview,
  current: AudiobookDesiredReconfigurationReview,
  selection: AudiobookDesiredReconfigurationSelection
): void {
  reviewed = parseAudiobookDesiredReconfigurationReview(reviewed, reviewed.settings.editionId, {
    qualityProfile: { kind: "current" },
    rootFolder: { kind: "current" },
    audioTarget: { kind: "current" },
  });
  current = parseAudiobookDesiredReconfigurationReview(
    current,
    reviewed.settings.editionId,
    selection
  );
  assertAudiobookDesiredReviewMatches(current.settings, reviewed.settings.snapshot, selection);
  if (
    !same(current.readiness, reviewed.readiness) ||
    current.jobHistoryRevision !== reviewed.jobHistoryRevision
  )
    throw new Error(t("residual.audiobook_source_readiness_jobs_or_policy_changed_re_85dcc4"));
}

export function assertAudiobookDesiredReconfigurationPreflight(
  reviewed: AudiobookDesiredReconfigurationReview,
  current: AudiobookDesiredReconfigurationReview
): void {
  if (!same(current, reviewed))
    throw new Error(t("residual.audiobook_source_candidate_readiness_or_policy_chang_fe61da"));
}

export function assertAudiobookDesiredReconfigurationPersistence(
  fresh: AudiobookDesiredReconfigurationReview,
  acknowledged: AudiobookDesiredReconfigurationReview
): void {
  if (!same(fresh, acknowledged))
    throw new Error(t("residual.saved_audio_wishes_do_not_match_a_fresh_persisted_re_947d16"));
}

export async function putAudiobookDesiredReconfiguration(
  editionId: string,
  reviewedValue: unknown,
  selection: AudiobookDesiredReconfigurationSelection
): Promise<AudiobookDesiredReconfigurationReview> {
  const reviewed = parseAudiobookDesiredReconfigurationReview(reviewedValue, editionId, selection);
  if (!reviewed.canSave)
    throw new Error((reviewed.reason ? applicationDisplayMessage(reviewed.reason, reviewed.reasonMessage) : null) ?? t("audiobookDesiredReconfiguration.currentEditionStateDoesNot"));
  const body: AudiobookDesiredReconfigurationWrite =
    AudiobookDesiredReconfigurationWriteSchema.parse({
      assignment: reviewed.settings.assignment,
      expectedRevision: reviewed.revision,
    });
  const response = await fetch(`${API_V1}${audiobookDesiredReconfigurationPath(editionId)}`, {
    method: "PUT",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status !== 200)
    throw new Error(t("residual.audio_wishes_were_not_confirmed_http_value0_review_a_2c3eaa", { value0: response.status }));
  const acknowledged = parseAudiobookDesiredReconfigurationReview(
    await response.json(),
    editionId,
    {
      qualityProfile: { kind: "current" },
      rootFolder: { kind: "current" },
      audioTarget: { kind: "current" },
    }
  );
  const settings = parseAudiobookDesiredAcknowledgement(
    acknowledged.settings,
    editionId,
    reviewed.settings,
    selection
  );
  if (
    !acknowledged.canSave ||
    acknowledged.readiness.materialRevision !== reviewed.readiness.materialRevision ||
    acknowledged.jobHistoryRevision !== reviewed.jobHistoryRevision
  )
    throw new Error(
      t("residual.the_save_acknowledgement_changed_retained_material_o_ef8b47")
    );
  return { ...acknowledged, settings };
}
