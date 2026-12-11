import { z } from "zod";
import path from "node:path";
import { musicTitleCopyRetirementApplySchema } from "@mediarr/contracts";
import {
  flacTagCopyReviewSchema,
  flacTitleCopyReviewSchema,
  musicTargetContainmentSchema,
  musicRenditionReceiptChainReferenceSchema,
  musicTargetReceiptSchema,
} from "@mediarr/storage";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
export const musicTitleCopyReceiptSchema = flacTitleCopyReviewSchema.shape.source.shape.identity
  .extend({ sha256: revision })
  .strict();
const requestV1 = z
  .object({
    version: z.literal(1),
    mode: z.enum(["tags", "mp3-tags"]).optional(),
    albumId: uuid,
    editionId: uuid,
    trackId: uuid,
    fileId: uuid,
    actorUserId: uuid,
    expectedRevision: revision,
    token: revision,
  })
  .strict();
const requestV2 = requestV1
  .extend({
    version: z.literal(2),
    kind: z.literal("music-rendition"),
    representationId: uuid,
    mode: z.enum(["tags", "mp3-tags"]),
  })
  .strict();
export const musicTitleCopyJobSchema = z.discriminatedUnion("version", [requestV1, requestV2]);
const containment = z.array(musicTargetContainmentSchema).length(4);
const bindingsV1 = z.object({ version: z.literal(1), request: requestV1, containment }).strict();
export const musicRenditionTagCopyOriginSchema = z
  .object({
    receiptChain: musicRenditionReceiptChainReferenceSchema,
    sourceReceipt: musicTargetReceiptSchema,
  })
  .strict();
const bindingsV2 = z
  .object({
    version: z.literal(2),
    kind: z.literal("music-rendition"),
    request: requestV2,
    containment,
    origin: musicRenditionTagCopyOriginSchema,
  })
  .strict();
export const musicTitleCopyBindingsSchema = z.discriminatedUnion("version", [
  bindingsV1,
  bindingsV2,
]);
const recoveryFields = {
  derivationId: z.string().regex(/^flac-title-[a-f0-9]{64}$/),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
};
const metadataHeader = z
  .object({
    derivationId: recoveryFields.derivationId,
    originalFileId: uuid,
    originalSha256: flacTagCopyReviewSchema.shape.source.shape.sha256,
    derivedSha256: flacTagCopyReviewSchema.shape.source.shape.sha256,
    originalRetained: z.literal(true),
    observedAt: z.string().max(40).datetime({ offset: true }),
  })
  .strict();
const titleMetadataV1 = metadataHeader.extend({
  version: z.literal(1),
  title: flacTitleCopyReviewSchema.shape.title,
  mode: z.undefined().optional(),
  tool: z.literal("metaflac 1.4.2"),
});
const tagMetadataV1 = metadataHeader.extend({
  version: z.literal(1),
  ...flacTagCopyReviewSchema.shape.tags.shape,
  /** Profile retag (TODO 277) that left some core tags untouched; FLAC only. */
  partial: z.literal(true).optional(),
  mode: z.enum(["tags", "mp3-tags"]),
  tool: z.enum(["metaflac 1.4.2", "jamp3 0.6.1"]),
});
const tagMetadataV2 = tagMetadataV1.extend({
  version: z.literal(2),
  kind: z.literal("music-rendition"),
  representationId: uuid,
  origin: musicRenditionTagCopyOriginSchema,
});

/** Stored provenance only; readers must bind these facts to their exact journals and scope. */
export const musicTitleCopyMetadataSchema = z
  .union([titleMetadataV1, tagMetadataV1, tagMetadataV2])
  .superRefine((metadata, context) => {
    if (metadata.mode === undefined) return;
    const fields = Object.keys(flacTagCopyReviewSchema.shape.tags.shape) as (keyof typeof metadata)[];
    const tags = flacTagCopyReviewSchema.shape.tags.safeParse(
      Object.fromEntries(
        fields.filter((key) => metadata[key] !== undefined).map((key) => [key, metadata[key]])
      )
    );
    if (!tags.success) for (const issue of tags.error.issues) context.addIssue({ ...issue });
    const core = (["title", "album", "discNumber", "trackNumber"] as const).filter(
      (key) => metadata[key] === undefined
    );
    // Bounded corrections always record all four; only a FLAC profile retag may be partial.
    if (core.length && (!metadata.partial || metadata.mode !== "tags"))
      context.addIssue({ code: "custom", path: [core[0]!], message: "Reviewed core tag missing" });
    if (metadata.partial && !core.length)
      context.addIssue({ code: "custom", path: ["partial"], message: "Partial retag is complete" });
    const expectedTool = metadata.mode === "mp3-tags" ? "jamp3 0.6.1" : "metaflac 1.4.2";
    if (metadata.tool !== expectedTool)
      context.addIssue({
        code: "custom",
        path: ["tool"],
        message: "Copy tool differs from its tag mode",
      });
  });
export const musicTitleCopyRecoveryJobSchema = z.discriminatedUnion("version", [
  requestV1.extend(recoveryFields).strict(),
  requestV2.extend(recoveryFields).strict(),
]);
const retirementV1 = z
  .object({ albumId: uuid, editionId: uuid, trackId: uuid, fileId: uuid, actorUserId: uuid })
  .extend({ ...musicTitleCopyRetirementApplySchema.shape, version: z.literal(1) })
  .strict();
export const musicTitleCopyRetirementJobSchema = z.discriminatedUnion("version", [
  retirementV1,
  retirementV1
    .extend({ version: z.literal(2), kind: z.literal("music-rendition"), representationId: uuid })
    .strict(),
]);

export function proposedMusicTagCopyName(original: string, token: string) {
  const suffix = ` [tagged-${token.slice(0, 12)}]${path.extname(original).toLowerCase()}`;
  let stem = "";
  for (const char of path.parse(original).name) {
    if (Buffer.byteLength(stem + char + suffix) > 255) break;
    stem += char;
  }
  return `${stem || "track"}${suffix}`;
}
