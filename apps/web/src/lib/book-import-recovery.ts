import { z } from "zod";

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const relativePath = text(4096)
  .min(1)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !/^[a-z]:/i.test(value) &&
      !value.split("/").some((part) => !part || part === "." || part === "..")
  );
const timestamp = z.string().max(40).datetime({ offset: true }).nullable();
const jobSchema = z
  .object({
    id: uuid,
    status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "paused"]),
  })
  .strict();
const rowSchema = z
  .object({
    planId: uuid,
    format: z.enum(["epub", "pdf", "mobi", "azw3"]).nullable(),
    status: z.enum(["pending", "completed", "review_required"]),
    journalStatus: text(100).nullable(),
    targetRelativePath: relativePath.nullable(),
    createdAt: timestamp,
    completedAt: timestamp,
    fileAssetId: uuid.nullable(),
    reviewRevision: revision.nullable(),
    recoveryAllowed: z.boolean(),
    reason: text(2000).nullable(),
    job: jobSchema.nullable(),
  })
  .strict()
  .refine((row) => row.format !== null || row.status === "review_required");
const pageSchema = z
  .object({
    workIdentityId: uuid,
    editionId: uuid,
    imports: z.array(rowSchema).max(50),
    truncated: z.boolean(),
  })
  .strict()
  .refine((page) => new Set(page.imports.map((row) => row.planId)).size === page.imports.length);
const reviewSchema = z.object({ workIdentityId: uuid, editionId: uuid, row: rowSchema }).strict();
const ackSchema = z
  .object({
    accepted: z.literal(true),
    workIdentityId: uuid,
    editionId: uuid,
    planId: uuid,
    reviewRevision: revision,
    jobId: uuid,
    status: z.enum(["queued", "reused"]),
  })
  .strict();
export type BookImportRecoveryPage = z.infer<typeof pageSchema>;
export type BookImportRecoveryRow = z.infer<typeof rowSchema>;
export type BookImportRecoveryReview = z.infer<typeof reviewSchema>;
export type BookImportRecoveryAcknowledgement = z.infer<typeof ackSchema>;

export function parseBookImportRecovery(
  value: unknown,
  workId: string,
  editionId: string
): BookImportRecoveryPage | null {
  const parsed = pageSchema.safeParse(value);
  return parsed.success &&
    parsed.data.workIdentityId === workId &&
    parsed.data.editionId === editionId
    ? parsed.data
    : null;
}

export function isBookImportRecoveryJobActive(value: unknown): boolean {
  const parsed = jobSchema.safeParse(value);
  return parsed.success && (parsed.data.status === "queued" || parsed.data.status === "running");
}

function recoverable(row: BookImportRecoveryRow) {
  return (
    row.status === "pending" &&
    row.format !== null &&
    row.recoveryAllowed &&
    row.journalStatus === "completed" &&
    row.reviewRevision !== null &&
    row.targetRelativePath !== null &&
    (!row.job || !["queued", "running", "paused"].includes(row.job.status))
  );
}

export function createBookImportRecoveryReview(
  page: BookImportRecoveryPage,
  planId: string
): BookImportRecoveryReview | null {
  const parsed = pageSchema.safeParse(page);
  const row = parsed.success ? parsed.data.imports.find((item) => item.planId === planId) : null;
  return parsed.success && row && recoverable(row)
    ? { workIdentityId: parsed.data.workIdentityId, editionId: parsed.data.editionId, row }
    : null;
}

export function bookImportRecoveryRequest(
  review: unknown,
  page: BookImportRecoveryPage
): { expectedRevision: string } | null {
  const parsed = reviewSchema.safeParse(review);
  if (!parsed.success) return null;
  const current = createBookImportRecoveryReview(page, parsed.data.row.planId);
  return current &&
    JSON.stringify(current) === JSON.stringify(parsed.data) &&
    current.row.reviewRevision
    ? { expectedRevision: current.row.reviewRevision }
    : null;
}

export function parseBookImportRecoveryAcknowledgement(
  value: unknown,
  review: BookImportRecoveryReview
): BookImportRecoveryAcknowledgement | null {
  const parsed = ackSchema.safeParse(value),
    selected = reviewSchema.safeParse(review);
  return parsed.success &&
    selected.success &&
    recoverable(selected.data.row) &&
    parsed.data.workIdentityId === selected.data.workIdentityId &&
    parsed.data.editionId === selected.data.editionId &&
    parsed.data.planId === selected.data.row.planId &&
    parsed.data.reviewRevision === selected.data.row.reviewRevision
    ? parsed.data
    : null;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const editionSchema = z.object({
  id: uuid,
  kind: z.literal("ebook"),
  isbn: text(256).nullable(),
  language: text(1000).nullable(),
  editionName: text(1000).nullable(),
});
const workSchema = z.object({
  identityId: uuid,
  title: text(1000).min(1),
  authorIdentityId: uuid.optional(),
  firstPublishedYear: z.number().int().nullable(),
  seriesName: text(1000).nullable(),
  seriesPosition: z.number().finite().nullable(),
  editions: z.array(z.unknown()),
});
const authorSchema = z.object({ identityId: uuid, name: text(1000).min(1) });

/** Stable identity/naming context only: newly attached assets are not a new identity review. */
export function bookImportRecoveryContext(
  detail: unknown,
  workId: string,
  editionId: string
): string | null {
  if (!record(detail)) return null;
  const work = workSchema.safeParse(detail.work);
  if (!work.success || work.data.identityId !== workId) return null;
  const members = work.data.editions.filter((item) => record(item) && item.id === editionId);
  if (members.length !== 1) return null;
  const edition = editionSchema.safeParse(members[0]);
  const author = detail.author == null ? null : authorSchema.safeParse(detail.author);
  if (
    !edition.success ||
    (author &&
      (!author.success ||
        (work.data.authorIdentityId !== undefined &&
          author.data.identityId !== work.data.authorIdentityId)))
  )
    return null;
  const { editions: _editions, ...parent } = work.data;
  return JSON.stringify({
    work: parent,
    edition: edition.data,
    author: author?.success ? author.data : null,
  });
}

export function bookImportRecoveryAccess(input: {
  workId: string;
  editionId: string;
  detail: unknown;
  detailReady: boolean;
  session: unknown;
  sessionReady: boolean;
  observe: unknown;
  observeReady: boolean;
}) {
  const context = bookImportRecoveryContext(input.detail, input.workId, input.editionId);
  const session = z
    .object({ user: z.object({ id: uuid, role: z.string().min(1).max(40) }) })
    .safeParse(input.session);
  const inspect = input.sessionReady && input.detailReady && context !== null && session.success;
  const recover =
    inspect &&
    session.success &&
    session.data.user.role === "admin" &&
    input.observeReady &&
    record(input.observe) &&
    input.observe.observe === false;
  return { inspect, recover, actor: session.success ? session.data.user.id : null, context };
}
