import { z } from "zod";
const uuid = z.uuid(),
  count = z.number().int().min(0).max(101),
  stamp = z.iso.datetime();
const text = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
export const mediaCollectionSource = z
  .object({
    sourceKind: z.enum(["collection", "tag"]),
    sourceId: z.string().min(1).max(128),
    domain: z.enum(["movie", "series"]),
    libraryId: z.string().min(1).max(128),
  })
  .strict()
  .refine((value) =>
    value.sourceKind === "collection"
      ? uuid.safeParse(value.sourceId).success
      : /^[1-9]\d{0,14}$/.test(value.sourceId) && Number.isSafeInteger(Number(value.sourceId))
  );
export type MediaCollectionSource = z.infer<typeof mediaCollectionSource>;
export type MediaCollectionRequest = MediaCollectionSource & {
  ruleId?: string;
  autoEnabled: boolean;
};
const states = z.enum([
  "queued",
  "dispatching",
  "ready",
  "held",
  "needs_review",
  "uncertain",
  "retired",
]);
const rule = z
  .object({
    id: uuid,
    sourceKind: z.enum(["collection", "tag"]),
    sourceId: z.string().min(1).max(128),
    domain: z.enum(["movie", "series"]),
    libraryId: z.string().min(1).max(128),
    title: text,
    revision: uuid,
    policyRevision: uuid,
    status: states,
    autoEnabled: z.boolean(),
    updatedAt: stamp,
  })
  .strict();
export const mediaCollectionListSchema = z
  .object({ rules: z.array(rule).max(50), incomplete: z.boolean() })
  .strict()
  .refine((value) => new Set(value.rules.map((row) => row.id)).size === value.rules.length);
export const mediaCollectionPolicySchema = rule.extend({ integrationId: uuid.nullable() }).strict();
export const mediaCollectionStatusSchema = mediaCollectionPolicySchema
  .extend({
    operation: z
      .object({
        id: uuid,
        status: z.enum(["queued", "dispatching", "completed", "needs_review", "uncertain"]),
        phase: z.enum(["reviewed", "create", "add", "remove", "verified"]),
        jobId: uuid.nullable(),
        reasonCode: z.string().max(128).nullable(),
        updatedAt: stamp,
      })
      .strict()
      .nullable(),
  })
  .strict();
export type MediaCollectionStatus = z.infer<typeof mediaCollectionStatusSchema>;
const previewSchema = z
  .object({
    status: z.enum(["ready", "held"]),
    previewToken: uuid.nullable(),
    expiresAt: stamp.nullable(),
    ruleId: uuid,
    source: mediaCollectionSource,
    sourceTitle: text,
    title: text,
    autoEnabled: z.boolean(),
    action: z.enum(["create", "update"]),
    reasonCodes: z.array(z.string().min(1).max(128)).max(32),
    memberCount: count,
    currentMemberCount: count.nullable(),
    additions: count.nullable(),
    removals: count.nullable(),
    members: z.array(z.object({ identityId: uuid, title: text }).strict()).max(100),
  })
  .strict();
export type MediaCollectionPreview = z.infer<typeof previewSchema>;
export function readMediaCollectionPreview(
  input: unknown,
  request: MediaCollectionRequest,
  now = Date.now()
): MediaCollectionPreview | null {
  const parsed = previewSchema.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  const source = mediaCollectionSource.safeParse({
    sourceKind: request.sourceKind,
    sourceId: request.sourceId,
    domain: request.domain,
    libraryId: request.libraryId,
  });
  if (
    !source.success ||
    JSON.stringify(value.source) !== JSON.stringify(source.data) ||
    value.autoEnabled !== request.autoEnabled ||
    (request.ruleId && value.ruleId !== request.ruleId) ||
    value.action !== (request.ruleId ? "update" : "create")
  )
    return null;
  if (value.status === "held")
    return value.previewToken === null &&
      value.expiresAt === null &&
      value.members.length === 0 &&
      value.reasonCodes.length > 0 &&
      ([value.currentMemberCount, value.additions, value.removals].every((n) => n === null) ||
        [value.currentMemberCount, value.additions, value.removals].every((n) => n !== null))
      ? value
      : null;
  if (
    !value.previewToken ||
    !value.expiresAt ||
    Date.parse(value.expiresAt) <= now ||
    Date.parse(value.expiresAt) > now + 20 * 60_000 ||
    value.reasonCodes.length ||
    value.currentMemberCount === null ||
    value.additions === null ||
    value.removals === null ||
    value.members.length !== value.memberCount ||
    value.memberCount === 0 ||
    value.memberCount > 100 ||
    value.currentMemberCount > 100 ||
    value.additions > 100 ||
    value.removals > 100 ||
    new Set(value.members.map((row) => row.identityId)).size !== value.members.length ||
    value.currentMemberCount + value.additions - value.removals !== value.memberCount ||
    (value.action === "create" && (value.currentMemberCount !== 0 || value.removals !== 0))
  )
    return null;
  return value;
}
export const mediaCollectionAckSchema = z
  .object({ jobId: uuid, ruleId: uuid, operationId: uuid })
  .strict();
export const collectionChoicesSchema = z.object({
  collections: z
    .array(
      z.object({
        identityId: uuid,
        domain: z.enum(["movie", "series", "anime"]),
        title: text,
        deletedAt: stamp.nullable(),
      })
    )
    .max(100),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(500),
});
export const collectionTagsSchema = z.object({
  catalog: z.array(z.object({ id: z.number().int().positive().safe(), label: text })).max(1000),
  catalogTruncated: z.boolean(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export const collectionLibrariesSchema = z.object({
  libraries: z
    .array(
      z.object({ id: z.string().min(1).max(128), name: text, kind: z.string().max(128).nullable() })
    )
    .max(1000),
});
export function mediaCollectionBusy(value: MediaCollectionStatus | undefined) {
  return (
    !!value &&
    (value.status === "queued" ||
      value.status === "dispatching" ||
      value.operation?.status === "queued" ||
      value.operation?.status === "dispatching")
  );
}
