import { canonicalBookIsbn } from "@mediarr/contracts";
import { z } from "zod";

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export type BookEditionIsbnValidation =
  | { valid: true; value: string | null }
  | { valid: false; reason: "type" | "blank" | "too-long" | "control" | "isbn" };

export function validateBookEditionIsbn(value: unknown): BookEditionIsbnValidation {
  if (value === null) return { valid: true, value: null };
  if (typeof value !== "string") return { valid: false, reason: "type" };
  if (new TextEncoder().encode(value).byteLength > 256) return { valid: false, reason: "too-long" };
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) return { valid: false, reason: "control" };
  const trimmed = value.trim();
  if (!trimmed) return { valid: false, reason: "blank" };
  if (!canonicalBookIsbn(trimmed)) return { valid: false, reason: "isbn" };
  return { valid: true, value: trimmed };
}

const isbnValue = z.custom<string | null>((value) => {
  const checked = validateBookEditionIsbn(value);
  return checked.valid;
});
const field = z
  .object({
    value: isbnValue,
    sourceProvider: z.literal("manual").nullable(),
    locked: z.boolean(),
  })
  .strict()
  .refine((row) => row.locked === (row.sourceProvider === "manual"));
const metadataSchema = z
  .object({
    workIdentityId: uuid,
    editionId: uuid,
    kind: z.literal("ebook"),
    isbn: isbnValue,
    field,
    revision,
  })
  .strict()
  .refine((row) => row.field.value === row.isbn);
const snapshotSchema = z
  .object({
    workId: uuid,
    editionId: uuid,
    isbn: isbnValue,
    field,
    revision,
  })
  .strict()
  .refine((row) => row.field.value === row.isbn);
const changeSchema = z
  .object({
    workId: uuid,
    editionId: uuid,
    expectedRevision: revision,
    reviewed: snapshotSchema,
    changes: z.object({ isbn: isbnValue }).strict(),
  })
  .strict()
  .refine(
    (row) =>
      row.workId === row.reviewed.workId &&
      row.editionId === row.reviewed.editionId &&
      row.expectedRevision === row.reviewed.revision &&
      row.changes.isbn !== row.reviewed.isbn
  );
export type BookEditionIsbnSnapshot = z.infer<typeof snapshotSchema>;
export type BookEditionIsbnChange = z.infer<typeof changeSchema>;
export type BookEditionIsbnRequest = Pick<BookEditionIsbnChange, "expectedRevision" | "changes">;
export interface BookEditionIsbnAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  expectedWorkId: string;
  expectedEditionId: string;
  work: unknown;
  edition: unknown;
}
const editionSchema = z
  .object({ id: uuid, kind: z.literal("ebook"), isbn: isbnValue })
  .passthrough();
const workSchema = z.object({ identityId: uuid, editions: z.array(z.unknown()) }).passthrough();

function currentEdition(work: unknown, edition: unknown, workId: string, editionId: string) {
  const parent = workSchema.safeParse(work);
  const selected = editionSchema.safeParse(edition);
  if (
    !parent.success ||
    !selected.success ||
    parent.data.identityId !== workId ||
    selected.data.id !== editionId
  )
    return null;
  const members = parent.data.editions.filter(
    (value) =>
      typeof value === "object" && value !== null && "id" in value && value.id === editionId
  );
  if (members.length !== 1) return null;
  const member = editionSchema.safeParse(members[0]);
  return member.success && member.data.isbn === selected.data.isbn ? selected.data : null;
}

export function resolveBookEditionIsbn(
  work: unknown,
  edition: unknown,
  metadata: unknown,
  expectedWorkId: string,
  expectedEditionId: string
): BookEditionIsbnSnapshot | null {
  const selected = currentEdition(work, edition, expectedWorkId, expectedEditionId);
  const parsed = metadataSchema.safeParse(metadata);
  if (
    !selected ||
    !parsed.success ||
    parsed.data.workIdentityId !== expectedWorkId ||
    parsed.data.editionId !== expectedEditionId ||
    parsed.data.isbn !== selected.isbn
  )
    return null;
  return {
    workId: expectedWorkId,
    editionId: expectedEditionId,
    isbn: parsed.data.isbn,
    field: parsed.data.field,
    revision: parsed.data.revision,
  };
}

export function bookEditionIsbnAccess(input: BookEditionIsbnAccessInput) {
  const denied = (reason: string) => ({ allowed: false as const, reason });
  if (!input.sessionReady) return denied("session-unknown");
  if (!input.isAdmin) return denied("admin-required");
  if (!input.observeReady || typeof input.observe !== "boolean") return denied("observe-unknown");
  if (input.observe) return denied("observe-active");
  if (!input.detailReady) return denied("detail-unknown");
  if (!currentEdition(input.work, input.edition, input.expectedWorkId, input.expectedEditionId))
    return denied("edition-unknown");
  return { allowed: true as const };
}

export function createBookEditionIsbnChange(
  snapshot: BookEditionIsbnSnapshot,
  desiredValue: unknown
): BookEditionIsbnChange | null {
  const parsed = snapshotSchema.safeParse(snapshot);
  const checked = validateBookEditionIsbn(desiredValue);
  if (
    !parsed.success ||
    !checked.valid ||
    desiredValue === parsed.data.isbn ||
    checked.value === parsed.data.isbn
  )
    return null;
  return {
    workId: parsed.data.workId,
    editionId: parsed.data.editionId,
    expectedRevision: parsed.data.revision,
    reviewed: parsed.data,
    changes: { isbn: checked.value },
  };
}

export function bookEditionIsbnRequest(change: unknown): BookEditionIsbnRequest | null {
  const parsed = changeSchema.safeParse(change);
  return parsed.success
    ? { expectedRevision: parsed.data.expectedRevision, changes: parsed.data.changes }
    : null;
}

export function isCurrentBookEditionIsbnChange(
  work: unknown,
  edition: unknown,
  metadata: unknown,
  expectedWorkId: string,
  expectedEditionId: string,
  change: unknown
): boolean {
  const parsed = changeSchema.safeParse(change);
  const current = resolveBookEditionIsbn(
    work,
    edition,
    metadata,
    expectedWorkId,
    expectedEditionId
  );
  return !!(
    parsed.success &&
    current &&
    parsed.data.workId === current.workId &&
    parsed.data.editionId === current.editionId &&
    parsed.data.expectedRevision === current.revision &&
    parsed.data.reviewed.isbn === current.isbn &&
    parsed.data.reviewed.field.value === current.field.value &&
    parsed.data.reviewed.field.sourceProvider === current.field.sourceProvider &&
    parsed.data.reviewed.field.locked === current.field.locked
  );
}

export function isBookEditionIsbnResponse(value: unknown, change: unknown): boolean {
  const saved = metadataSchema.safeParse(value);
  const reviewed = changeSchema.safeParse(change);
  return !!(
    saved.success &&
    reviewed.success &&
    saved.data.workIdentityId === reviewed.data.workId &&
    saved.data.editionId === reviewed.data.editionId &&
    saved.data.isbn === reviewed.data.changes.isbn &&
    saved.data.field.sourceProvider === "manual" &&
    saved.data.field.locked &&
    saved.data.revision !== reviewed.data.expectedRevision
  );
}
