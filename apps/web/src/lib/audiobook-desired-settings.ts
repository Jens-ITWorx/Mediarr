import { t } from "../i18n/messages.js";
import {
  AudiobookDesiredSettingsReviewSchema,
  AudioRenditionTargetSchema,
  API_V1,
  type AudiobookDesiredAssignmentSnapshot,
  type AudiobookDesiredAssignmentValues,
  type AudiobookDesiredSettingsReview,
  type AudioRenditionTarget,
} from "@mediarr/contracts";
import { ApiRequestError } from "./api.js";

export type DesiredChoice<T> =
  { kind: "current" } | { kind: "default" } | { kind: "value"; value: T };
export type DesiredTargetChoice =
  { kind: "current" } | { kind: "default" } | { kind: "target"; value: AudioRenditionTarget };

export interface AudiobookDesiredSettingsSelection {
  qualityProfile: DesiredChoice<string>;
  rootFolder: DesiredChoice<string>;
  audioTarget: DesiredTargetChoice;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export function audiobookDesiredSettingsPath(editionId: string): string {
  if (!uuid.test(editionId)) throw new Error(t("residual.invalid_audiobook_edition_identity_b45a61"));
  return `/audiobooks/${editionId}/desired-assignment`;
}

export function audiobookDesiredSettingsQuery(
  selection: AudiobookDesiredSettingsSelection
): string {
  const query = new URLSearchParams();
  if (selection.qualityProfile.kind === "default") query.set("qualityProfileId", "default");
  if (selection.qualityProfile.kind === "value")
    query.set("qualityProfileId", selection.qualityProfile.value);
  if (selection.rootFolder.kind === "default") query.set("rootFolderId", "default");
  if (selection.rootFolder.kind === "value") query.set("rootFolderId", selection.rootFolder.value);
  if (selection.audioTarget.kind === "default") query.set("audioTarget", "default");
  if (selection.audioTarget.kind === "target") {
    const target = AudioRenditionTargetSchema.parse(selection.audioTarget.value);
    query.set("audioTarget", JSON.stringify(target));
  }
  const encoded = query.toString();
  return encoded ? `?${encoded}` : "";
}

export function parseAudiobookDesiredSettingsReview(
  value: unknown,
  editionId: string
): AudiobookDesiredSettingsReview {
  const parsed = AudiobookDesiredSettingsReviewSchema.safeParse(value);
  if (
    !uuid.test(editionId) ||
    !parsed.success ||
    parsed.data.editionId !== editionId ||
    parsed.data.snapshot.editionId !== editionId ||
    (parsed.data.assignment.qualityProfileId !== null &&
      parsed.data.resolvedProfileId !== parsed.data.assignment.qualityProfileId) ||
    (parsed.data.assignment.rootFolderId !== null &&
      !parsed.data.rootOptions.some(
        (root) =>
          root.id === parsed.data.assignment.rootFolderId && root.path === parsed.data.libraryRoot
      )) ||
    (parsed.data.assignment.audioTarget !== null &&
      !same(parsed.data.audioPolicy.target, parsed.data.assignment.audioTarget))
  )
    throw new Error(t("residual.audiobook_desired_settings_could_not_be_verified_ret_e8256d"));
  return parsed.data;
}

export function expectedAudiobookDesiredAssignment(
  snapshot: AudiobookDesiredAssignmentSnapshot,
  selection: AudiobookDesiredSettingsSelection
): AudiobookDesiredAssignmentValues {
  return {
    qualityProfileId:
      selection.qualityProfile.kind === "current"
        ? snapshot.assignment.qualityProfileId
        : selection.qualityProfile.kind === "default"
          ? null
          : selection.qualityProfile.value,
    rootFolderId:
      selection.rootFolder.kind === "current"
        ? snapshot.assignment.rootFolderId
        : selection.rootFolder.kind === "default"
          ? null
          : selection.rootFolder.value,
    audioTarget:
      selection.audioTarget.kind === "current"
        ? snapshot.assignment.audioTarget
        : selection.audioTarget.kind === "default"
          ? null
          : AudioRenditionTargetSchema.parse(selection.audioTarget.value),
  };
}

export function assertAudiobookDesiredReviewMatches(
  review: AudiobookDesiredSettingsReview,
  baseline: AudiobookDesiredAssignmentSnapshot,
  selection: AudiobookDesiredSettingsSelection
): void {
  if (
    !same(review.snapshot, baseline) ||
    !same(review.assignment, expectedAudiobookDesiredAssignment(baseline, selection))
  )
    throw new Error(t("residual.audiobook_assignment_changed_or_the_reviewed_choices_5f0126"));
}

export function parseAudiobookDesiredAcknowledgement(
  value: unknown,
  editionId: string,
  reviewed: AudiobookDesiredSettingsReview,
  selection: AudiobookDesiredSettingsSelection
): AudiobookDesiredSettingsReview {
  reviewed = parseAudiobookDesiredSettingsReview(reviewed, editionId);
  const acknowledged = parseAudiobookDesiredSettingsReview(value, editionId);
  const unchanged =
    reviewed.snapshot.source === "desired" &&
    same(reviewed.snapshot.assignment, reviewed.assignment);
  if (
    !same(
      acknowledged.assignment,
      expectedAudiobookDesiredAssignment(reviewed.snapshot, selection)
    ) ||
    !same(acknowledged.snapshot.assignment, acknowledged.assignment) ||
    acknowledged.snapshot.source !== "desired" ||
    acknowledged.policyRevision !== reviewed.policyRevision ||
    acknowledged.rootRevision !== reviewed.rootRevision ||
    acknowledged.snapshot.sequence !== reviewed.snapshot.sequence + (unchanged ? 0 : 1) ||
    (unchanged && !same(acknowledged.snapshot, reviewed.snapshot)) ||
    (!unchanged && acknowledged.snapshot.revision === reviewed.snapshot.revision) ||
    (reviewed.snapshot.source === "desired" &&
      acknowledged.snapshot.createdAt !== reviewed.snapshot.createdAt) ||
    (!unchanged &&
      reviewed.snapshot.updatedAt !== null &&
      (acknowledged.snapshot.updatedAt === null ||
        Date.parse(acknowledged.snapshot.updatedAt) <= Date.parse(reviewed.snapshot.updatedAt)))
  )
    throw new Error(
      t("residual.the_save_acknowledgement_could_not_be_verified_revie_bd7f4d")
    );
  return acknowledged;
}

export async function putAudiobookDesiredSettings(
  editionId: string,
  reviewed: AudiobookDesiredSettingsReview,
  selection: AudiobookDesiredSettingsSelection
): Promise<AudiobookDesiredSettingsReview> {
  assertAudiobookDesiredReviewMatches(reviewed, reviewed.snapshot, selection);
  const response = await fetch(`${API_V1}${audiobookDesiredSettingsPath(editionId)}`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      assignment: reviewed.assignment,
      expectedRevision: reviewed.revision,
      expectedPolicyRevision: reviewed.policyRevision,
      expectedRootRevision: reviewed.rootRevision,
    }),
  });
  if (response.status !== 200)
    throw new ApiRequestError(
      {
        code: "INTERNAL",
        message: t("residual.audio_settings_were_not_confirmed_http_value0_review_4fe5a0", { value0: response.status }),
        correlationId: "unknown",
      },
      response.status
    );
  return parseAudiobookDesiredAcknowledgement(
    await response.json(),
    editionId,
    reviewed,
    selection
  );
}

export function assertAudiobookDesiredPersistence(
  fresh: AudiobookDesiredSettingsReview,
  acknowledged: AudiobookDesiredSettingsReview
): void {
  if (
    !same(fresh.assignment, acknowledged.assignment) ||
    !same(fresh.snapshot.assignment, acknowledged.assignment) ||
    !same(fresh.snapshot, acknowledged.snapshot) ||
    fresh.revision !== acknowledged.revision ||
    fresh.policyRevision !== acknowledged.policyRevision ||
    fresh.rootRevision !== acknowledged.rootRevision
  )
    throw new Error(
      t("residual.saved_settings_do_not_match_the_fresh_edition_review_e52a23")
    );
}
