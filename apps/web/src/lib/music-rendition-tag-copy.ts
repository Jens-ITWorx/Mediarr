import { t } from "../i18n/messages.js";
import { hasPairedAlbumArtist } from "./music-tag-copy-fields.js";
import {
  musicRenditionOrganizationTargetSchema,
  musicRenditionTagCopyReviewQuerySchema,
  musicRenditionTagCopyOperationQuerySchema,
  musicRenditionTagCopyReviewSchema,
  musicRenditionTagCopyHistorySchema,
  musicRenditionTagCopyRetirementReviewSchema,
  musicRenditionTagCopyApplySchema,
  musicRenditionTagCopyRecoverySchema,
  musicRenditionTagCopyRetirementApplySchema,
  musicRenditionTagCopyAckSchema,
} from "@mediarr/contracts";
import { audioBase, type AudioTarget, type AudioLiveContext } from "./music-rendition-audio.js";

export type TagCopyMode = "tags" | "mp3-tags";
export type TagCopyReview = ReturnType<typeof parseTagCopyReview>;
export type TagCopyHistory = ReturnType<typeof parseTagCopyHistory>;
export type TagCopyOperation = TagCopyHistory["operations"][number];
export type TagCopyRetirement = ReturnType<typeof parseTagCopyRetirement>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function assertScope(
  value: { actorUserId: string; target: AudioTarget },
  target: AudioTarget,
  actorId: string
) {
  if (
    value.actorUserId !== actorId ||
    !same(value.target, musicRenditionOrganizationTargetSchema.parse(target))
  )
    throw new Error(t("residual.tagged_copy_scope_changed_fad831"));
}
export function observedTagCopyMode(
  evidenceStatus: string,
  codec: string | null | undefined
): TagCopyMode | null {
  if (evidenceStatus !== "recorded") return null;
  return codec === "flac" ? "tags" : codec === "mp3" ? "mp3-tags" : null;
}
export function tagCopyReadPath(
  target: AudioTarget,
  kind: "review" | "history" | "retirement-review",
  options: { revision?: string; mode?: TagCopyMode; derivationId?: string } = {}
) {
  const t = musicRenditionOrganizationTargetSchema.parse(target);
  const base = { editionId: t.editionId, fileAssetId: t.fileAssetId };
  const query =
    kind === "review"
      ? musicRenditionTagCopyReviewQuerySchema.parse({
          ...base,
          expectedRevision: options.revision,
          mode: options.mode,
        })
      : kind === "retirement-review"
        ? musicRenditionTagCopyOperationQuerySchema.parse({
            ...base,
            derivationId: options.derivationId,
          })
        : base;
  return `${audioBase(t)}/tag-copy-${kind}?${new URLSearchParams(query)}`;
}
export function parseTagCopyReview(
  value: unknown,
  target: AudioTarget,
  actorId: string,
  mode: TagCopyMode,
  revision: string
) {
  const result = musicRenditionTagCopyReviewSchema.parse(value);
  assertScope(result, target, actorId);
  if (result.preview.mode !== mode || result.preview.expectedRevision !== revision || !hasPairedAlbumArtist(result.preview.tags) || result.preview.tags !== undefined && Object.hasOwn(result.preview.tags.proposed, "albumArtist") && mode !== "mp3-tags")
    throw new Error(t("residual.tagged_copy_source_changed_119188"));
  return result;
}
export function parseTagCopyHistory(value: unknown, target: AudioTarget, actorId: string) {
  const result = musicRenditionTagCopyHistorySchema.parse(value);
  assertScope(result, target, actorId);
  return result;
}
export function parseTagCopyRetirement(
  value: unknown,
  target: AudioTarget,
  actorId: string,
  mode: TagCopyMode,
  derivationId: string
) {
  const result = musicRenditionTagCopyRetirementReviewSchema.parse(value);
  assertScope(result, target, actorId);
  if (result.mode !== mode || result.preview.derivationId !== derivationId)
    throw new Error(t("residual.retirement_scope_changed_56e091"));
  return result;
}
export function parseTagCopyAck(
  value: unknown,
  target: AudioTarget,
  mode: TagCopyMode,
  derivationId: string
) {
  const result = musicRenditionTagCopyAckSchema.parse(value);
  if (
    !same(result.target, musicRenditionOrganizationTargetSchema.parse(target)) ||
    result.mode !== mode ||
    result.derivationId !== derivationId
  )
    throw new Error(t("residual.tagged_copy_acknowledgement_changed_759c9d"));
  return result;
}

type Intent =
  | { action: "create"; review: TagCopyReview }
  | { action: "recover"; operation: TagCopyOperation }
  | { action: "retire"; operation: TagCopyOperation; retirement: TagCopyRetirement };
export type TagCopyTicket = Readonly<
  {
    scope: string;
    generation: number;
    connectivity: number;
    actorId: string;
    key: string;
    target: AudioTarget;
    mode: TagCopyMode;
    history: TagCopyHistory;
  } & Intent
>;
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
export function createTagCopyTicket(ticket: TagCopyTicket): TagCopyTicket {
  return freeze(structuredClone(ticket));
}
export function tagCopyTicketIsCurrent(
  ticket: TagCopyTicket,
  live: AudioLiveContext,
  online: boolean,
  confirmation: string | null
) {
  return (
    online &&
    live.alive &&
    live.parentCurrent &&
    !live.sessionError &&
    live.role === "admin" &&
    live.actorId === ticket.actorId &&
    live.scope === ticket.scope &&
    live.generation === ticket.generation &&
    live.connectivity === ticket.connectivity &&
    confirmation === ticket.key
  );
}
export function tagCopyPreflightBody(
  ticket: TagCopyTicket,
  rawHistory: unknown,
  rawReview?: unknown,
  rawRetirement?: unknown
) {
  const history = parseTagCopyHistory(rawHistory, ticket.target, ticket.actorId);
  if (!same(history, ticket.history)) throw new Error(t("residual.tagged_copy_history_changed_6af029"));
  const body = {
    version: 1,
    editionId: ticket.target.editionId,
    fileAssetId: ticket.target.fileAssetId,
    expectedActorUserId: ticket.actorId,
  };
  if (ticket.action === "create") {
    const review = parseTagCopyReview(
      rawReview,
      ticket.target,
      ticket.actorId,
      ticket.mode,
      ticket.review.preview.expectedRevision
    );
    if (
      !same(review, ticket.review) ||
      review.preview.status !== "ready" ||
      !review.preview.token ||
      !review.preview.derivationId
    )
      throw new Error(t("residual.tagged_copy_review_changed_f3c0ac"));
    return musicRenditionTagCopyApplySchema.parse({
      ...body,
      expectedRevision: review.preview.expectedRevision,
      token: review.preview.token,
      mode: ticket.mode,
    });
  }
  const operation = history.operations.find(
    (row) => row.derivationId === ticket.operation.derivationId
  );
  if (
    !operation ||
    !same(operation, ticket.operation) ||
    operation.mode !== ticket.mode ||
    !(ticket.action === "recover" ? operation.canRecover : operation.canRetire)
  )
    throw new Error(t("residual.tagged_copy_operation_changed_449331"));
  if (ticket.action === "recover")
    return musicRenditionTagCopyRecoverySchema.parse({
      ...body,
      derivationId: operation.derivationId,
    });
  const review = parseTagCopyRetirement(
    rawRetirement,
    ticket.target,
    ticket.actorId,
    ticket.mode,
    operation.derivationId
  );
  if (
    !same(review, ticket.retirement) ||
    review.preview.status !== "ready" ||
    !review.preview.token ||
    review.preview.revision !== operation.revision
  )
    throw new Error(t("residual.retirement_review_changed_289d96"));
  return musicRenditionTagCopyRetirementApplySchema.parse({
    ...body,
    derivationId: operation.derivationId,
    expectedRevision: review.preview.expectedRevision,
    revision: review.preview.revision,
    token: review.preview.token,
  });
}
