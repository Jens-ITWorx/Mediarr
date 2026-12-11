import { z } from "zod";
import { bookImportRecoveryAccess } from "./book-import-recovery.js";

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const planId = z.string().regex(/^book-rename-[a-f0-9]{64}$/);
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const relative = text(4096)
  .min(1)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !/^[a-z]:/i.test(value) &&
      !value.split("/").some((part) => !part || part === "." || part === "..")
  );
const scopeSchema = z
  .object({
    workIdentityId: uuid,
    editionId: uuid,
    fileAssetId: uuid,
    format: z.enum(["epub", "pdf", "mobi", "azw3"]),
  })
  .strict();
export type BookOrganizationTarget = z.infer<typeof scopeSchema>;
const reviewSchema = scopeSchema
  .extend({
    status: z.enum(["ready", "unchanged", "review_required"]),
    expectedRevision: revision.nullable(),
    canApply: z.boolean(),
    reason: text(2000).nullable(),
    sourceRelativePath: relative,
    targetRelativePath: relative,
  })
  .strict()
  .refine((value) =>
    value.status === "ready"
      ? value.expectedRevision !== null &&
        value.sourceRelativePath !== value.targetRelativePath &&
        value.reason === null
      : value.expectedRevision === null &&
        !value.canApply &&
        (value.status !== "unchanged" || value.sourceRelativePath === value.targetRelativePath)
  );
const jobSchema = z
  .object({
    id: uuid,
    status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "paused"]),
  })
  .strict();
const operationSchema = z
  .object({
    planId,
    status: z.enum([
      "planned",
      "executing",
      "metadata_pending",
      "needs_review",
      "completed",
      "cancelled",
      "review_required",
    ]),
    expectedRevision: revision.nullable(),
    recoveryAllowed: z.boolean(),
    cancellationAllowed: z.boolean(),
    job: jobSchema.nullable(),
    sourceRelativePath: relative.nullable(),
    targetRelativePath: relative.nullable(),
    reason: text(2000).nullable(),
  })
  .strict()
  .refine(
    (value) =>
      !value.recoveryAllowed ||
      (value.status === "metadata_pending" &&
        value.expectedRevision !== null &&
        value.sourceRelativePath !== null &&
        value.targetRelativePath !== null)
  )
  .refine(
    (value) =>
      !value.cancellationAllowed ||
      (value.status === "planned" &&
        !value.recoveryAllowed &&
        value.expectedRevision !== null &&
        value.sourceRelativePath !== null &&
        value.targetRelativePath !== null)
  );
const historySchema = scopeSchema
  .extend({ operations: z.array(operationSchema).max(50), truncated: z.boolean() })
  .strict()
  .refine(
    (value) => new Set(value.operations.map((row) => row.planId)).size === value.operations.length
  );
const commandSchema = scopeSchema
  .extend({ kind: z.enum(["apply", "recover", "cancel"]), planId, expectedRevision: revision })
  .strict();
const ackSchema = scopeSchema
  .extend({ accepted: z.literal(true), planId, jobId: uuid, status: z.enum(["queued", "reused"]) })
  .strict();
const cancellationAckSchema = scopeSchema
  .extend({
    accepted: z.literal(true),
    planId,
    expectedRevision: revision,
    status: z.literal("cancelled"),
  })
  .strict();
export type BookOrganizationReview = z.infer<typeof reviewSchema>;
export type BookOrganizationHistory = z.infer<typeof historySchema>;
export type BookOrganizationCommand = z.infer<typeof commandSchema>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const scopeOf = (value: BookOrganizationTarget): BookOrganizationTarget => ({
  workIdentityId: value.workIdentityId,
  editionId: value.editionId,
  fileAssetId: value.fileAssetId,
  format: value.format,
});
const sameScope = (value: BookOrganizationTarget, target: BookOrganizationTarget) =>
  same(scopeOf(value), scopeOf(target));

export function parseBookOrganizationTarget(value: unknown): BookOrganizationTarget | null {
  const parsed = scopeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseBookOrganizationReview(
  value: unknown,
  target: BookOrganizationTarget
): BookOrganizationReview | null {
  const parsed = reviewSchema.safeParse(value),
    scope = scopeSchema.safeParse(target);
  return parsed.success && scope.success && sameScope(parsed.data, scope.data) ? parsed.data : null;
}
export function parseBookOrganizationHistory(
  value: unknown,
  target: BookOrganizationTarget
): BookOrganizationHistory | null {
  const parsed = historySchema.safeParse(value),
    scope = scopeSchema.safeParse(target);
  return parsed.success && scope.success && sameScope(parsed.data, scope.data) ? parsed.data : null;
}
export function createBookOrganizationCommand(
  reviewed: unknown,
  current: unknown,
  retainedPlanId?: string,
  action: "recover" | "cancel" = "recover"
): BookOrganizationCommand | null {
  if (retainedPlanId) {
    const first = historySchema.safeParse(reviewed),
      latest = historySchema.safeParse(current);
    if (!first.success || !latest.success || !sameScope(first.data, latest.data)) return null;
    const before = first.data.operations.find((row) => row.planId === retainedPlanId);
    const after = latest.data.operations.find((row) => row.planId === retainedPlanId);
    if (
      !before ||
      !after ||
      !same(before, after) ||
      !after.expectedRevision ||
      (after.job && !["succeeded", "failed", "cancelled"].includes(after.job.status))
    )
      return null;
    if (action === "cancel" ? !after.cancellationAllowed : !after.recoveryAllowed || !after.job)
      return null;
    return {
      ...scopeOf(latest.data),
      kind: action,
      planId: retainedPlanId,
      expectedRevision: after.expectedRevision,
    };
  }
  if (action === "cancel") return null;
  const first = reviewSchema.safeParse(reviewed),
    latest = reviewSchema.safeParse(current);
  if (
    !first.success ||
    !latest.success ||
    !same(first.data, latest.data) ||
    latest.data.status !== "ready" ||
    !latest.data.canApply ||
    !latest.data.expectedRevision
  )
    return null;
  return {
    ...scopeOf(latest.data),
    kind: "apply",
    planId: `book-rename-${latest.data.expectedRevision}`,
    expectedRevision: latest.data.expectedRevision,
  };
}
export function parseBookOrganizationAcknowledgement(
  value: unknown,
  reviewed: BookOrganizationCommand
) {
  const ack = ackSchema.safeParse(value),
    command = commandSchema.safeParse(reviewed);
  return ack.success &&
    command.success &&
    command.data.kind !== "cancel" &&
    sameScope(ack.data, command.data) &&
    ack.data.planId === command.data.planId
    ? ack.data
    : null;
}
export function parseBookOrganizationCancellationAcknowledgement(
  value: unknown,
  reviewed: BookOrganizationCommand
) {
  const ack = cancellationAckSchema.safeParse(value),
    command = commandSchema.safeParse(reviewed);
  return ack.success &&
    command.success &&
    command.data.kind === "cancel" &&
    sameScope(ack.data, command.data) &&
    ack.data.planId === command.data.planId &&
    ack.data.expectedRevision === command.data.expectedRevision
    ? ack.data
    : null;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fileSchema = z.object({
  id: uuid,
  path: text(16_384).min(1),
  size_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  missing_since: z.null().optional(),
  post_processing_until: z.null().optional(),
});
const assetSchema = z.object({
  format: scopeSchema.shape.format,
  partNumber: z.null(),
  file: fileSchema,
});
export function bookOrganizationAccess(
  input: Parameters<typeof bookImportRecoveryAccess>[0] & { target: BookOrganizationTarget }
) {
  const base = bookImportRecoveryAccess(input),
    target = scopeSchema.safeParse(input.target);
  const session = record(input.session) && record(input.session.user) ? input.session.user : null;
  let context: string | null = null;
  if (
    target.success &&
    target.data.workIdentityId === input.workId &&
    target.data.editionId === input.editionId &&
    record(input.detail) &&
    record(input.detail.work) &&
    Array.isArray(input.detail.work.editions)
  ) {
    const matches: { editionId: unknown; asset: z.infer<typeof assetSchema> }[] = [];
    let invalid = false;
    for (const edition of input.detail.work.editions) {
      if (!record(edition) || !Array.isArray(edition.assets)) continue;
      for (const raw of edition.assets) {
        if (!record(raw) || !record(raw.file) || raw.file.id !== target.data.fileAssetId) continue;
        const asset = assetSchema.safeParse(raw);
        if (!asset.success) {
          invalid = true;
          continue;
        }
        matches.push({ editionId: edition.id, asset: asset.data });
      }
    }
    if (
      !invalid &&
      matches.length === 1 &&
      matches[0]!.editionId === input.editionId &&
      matches[0]!.asset.format === target.data.format
    )
      context = JSON.stringify({ identity: base.context, asset: matches[0]!.asset });
  }
  const inspect = base.inspect && context !== null && session?.role === "admin";
  return { inspect, mutate: inspect && base.recover, actor: base.actor, context };
}
