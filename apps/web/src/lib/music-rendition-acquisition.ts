import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import { t } from "../i18n/messages.js";
import {
  musicRenditionAcquisitionConfirmSchema,
  musicRenditionAcquisitionQueuedSchema,
  musicRenditionAcquisitionReviewSchema,
  musicRenditionAcquisitionTargetSchema,
  type MusicRenditionAcquisitionConfirm,
  type MusicRenditionAcquisitionQueued,
  type MusicRenditionAcquisitionReview,
} from "@mediarr/contracts";
import { z } from "zod";

const uuid = z.string().uuid();
const privatePath = /(?:[A-Za-z]:[\\/]|\\\\|(?:^|[^A-Za-z0-9])\/(?:[^\s/]+\/)*[^\s,;)]*)/;
export type MusicRenditionAcquisitionTarget = MusicRenditionAcquisitionReview["target"];

export type MusicRenditionAcquisitionContext = {
  albumId: string;
  editionId: string;
  representationId: string;
  actorUserId: string;
};

export type MusicRenditionAcquisitionSubmission = Readonly<{
  review: MusicRenditionAcquisitionReview;
  actorId: string;
  scope: string;
  generation: number;
  connectivity: number;
  parentRevision: string;
  confirmationKey: string;
}>;

export type MusicRenditionAcquisitionLiveContext = {
  scope: string;
  generation: number;
  connectivity: number;
  alive: boolean;
  actorUserId: string | null;
  actorRole: string | null;
  sessionError: boolean;
  parentCurrent: boolean;
  parentRevision: string;
};

export function musicRenditionAcquisitionReviewPath(
  albumId: string,
  representationId: string,
  editionId: string
): string {
  if (!uuid.safeParse(albumId).success || !uuid.safeParse(representationId).success)
    throw new Error(t("residual.invalid_acquisition_target_2bac25"));
  const query = new URLSearchParams({ editionId: uuid.parse(editionId) });
  return `/music/albums/${albumId}/representations/${representationId}/acquisition-review?${query}`;
}

export function musicRenditionAcquisitionAcquirePath(
  albumId: string,
  representationId: string
): string {
  if (!uuid.safeParse(albumId).success || !uuid.safeParse(representationId).success)
    throw new Error(t("residual.invalid_acquisition_target_2bac25"));
  return `/music/albums/${albumId}/representations/${representationId}/acquire`;
}

export function parseMusicRenditionAcquisitionReview(
  value: unknown,
  context: MusicRenditionAcquisitionContext
): MusicRenditionAcquisitionReview {
  const parsed = musicRenditionAcquisitionReviewSchema.safeParse(value);
  const expectedTarget = musicRenditionAcquisitionTargetSchema.safeParse({
    albumIdentityId: context.albumId,
    editionId: context.editionId,
    representationId: context.representationId,
  });
  if (
    !parsed.success ||
    !expectedTarget.success ||
    !uuid.safeParse(context.actorUserId).success ||
    parsed.data.actorUserId !== context.actorUserId ||
    parsed.data.target.albumIdentityId !== expectedTarget.data.albumIdentityId ||
    parsed.data.target.editionId !== expectedTarget.data.editionId ||
    parsed.data.target.representationId !== expectedTarget.data.representationId
  )
    throw new Error(t("musicRenditionAcquisition.acquisitionReviewCouldNotBe"));
  return parsed.data;
}

export function musicRenditionAcquisitionConfirmBody(
  review: MusicRenditionAcquisitionReview
): MusicRenditionAcquisitionConfirm {
  return musicRenditionAcquisitionConfirmSchema.parse({
    version: 1,
    editionId: review.target.editionId,
    expectedBindingRevision: review.bindingRevision,
    reviewToken: review.reviewToken,
  });
}

export function musicRenditionAcquisitionReviewMatches(
  current: MusicRenditionAcquisitionReview,
  saved: MusicRenditionAcquisitionReview
): boolean {
  return JSON.stringify(current) === JSON.stringify(saved);
}

export function parseMusicRenditionAcquisitionAck(
  value: unknown,
  target: MusicRenditionAcquisitionTarget
): MusicRenditionAcquisitionQueued {
  const parsed = musicRenditionAcquisitionQueuedSchema.safeParse(value);
  const expected = musicRenditionAcquisitionTargetSchema.safeParse(target);
  if (
    !parsed.success ||
    !expected.success ||
    parsed.data.target.albumIdentityId !== expected.data.albumIdentityId ||
    parsed.data.target.editionId !== expected.data.editionId ||
    parsed.data.target.representationId !== expected.data.representationId
  )
    throw new Error(t("residual.acquisition_acknowledgement_could_not_be_verified_b84ee1"));
  return parsed.data;
}

export function musicRenditionAcquisitionPublicReason(reason: string | null, reasonMessage?: ApiMessageDescriptor): string {
  const safe = reason?.trim();
  return safe && !privatePath.test(safe) ? applicationDisplayMessage(safe, reasonMessage) : t("residual.acquisition_is_unavailable_for_this_slot_cf76ff");
}

export function musicRenditionAcquisitionRootLabel(label: string): string {
  return privatePath.test(label) ? t("musicRenditionAcquisition.registeredRoot") : label;
}

export function musicRenditionAcquisitionTicketIsCurrent(
  ticket: MusicRenditionAcquisitionSubmission,
  live: MusicRenditionAcquisitionLiveContext,
  online: boolean,
  confirmedKey: string | null
): boolean {
  return (
    online &&
    live.alive &&
    !live.sessionError &&
    live.actorRole === "admin" &&
    live.actorUserId === ticket.actorId &&
    ticket.actorId === ticket.review.actorUserId &&
    live.scope === ticket.scope &&
    live.generation === ticket.generation &&
    live.connectivity === ticket.connectivity &&
    live.parentCurrent &&
    live.parentRevision === ticket.parentRevision &&
    confirmedKey === ticket.confirmationKey &&
    ticket.review.access.canAcquire
  );
}
