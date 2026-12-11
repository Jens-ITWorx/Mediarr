import { z } from "zod";
const uuid = z.uuid(),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z.number().int().nonnegative().safe();
const connection = z.object({
  id: uuid,
  kind: z.enum(["komga", "kavita"]),
  name: z.string().min(1).max(4096),
});
const choices = z.object({ connections: z.array(connection).max(100), incomplete: z.boolean() });
export type ReadingConnection = z.infer<typeof connection>;
export function readReadingConnections(input: unknown) {
  const parsed = choices.safeParse(input);
  return parsed.success &&
    new Set(parsed.data.connections.map((row) => row.id)).size === parsed.data.connections.length
    ? parsed.data
    : null;
}
const source = z.object({ domain: z.enum(["book", "comic"]), identityId: uuid, parentId: uuid });
export type ReadingSource = z.infer<typeof source>;
const base = z.object({
  integrationId: uuid,
  fileAssetId: uuid,
  reasonCode: z.string().min(1).max(200).nullable(),
  source: source.nullable(),
  connection: connection.omit({ id: true }).optional(),
  progress: z.object({
    state: z.enum(["read", "reading", "unread", "unknown"]),
    pagesRead: count.nullable(),
    pagesTotal: count.min(1).nullable(),
    observedAt: z.iso.datetime(),
    providerUpdatedAt: z.iso.datetime().nullable(),
  }),
});
export type ReadingProgress = z.infer<typeof base>;
export type ReadingTarget = ReadingSource & { fileAssetId: string; title: string };
export function readReadingProgress(
  input: unknown,
  selected: ReadingConnection,
  target: ReadingTarget
): ReadingProgress | null {
  const parsed = base.safeParse(input);
  if (!parsed.success) return null;
  const result = parsed.data,
    p = result.progress;
  if (
    result.integrationId !== selected.id ||
    result.fileAssetId !== target.fileAssetId ||
    (result.connection && result.connection.kind !== selected.kind) ||
    (result.source &&
      (result.source.domain !== target.domain ||
        result.source.identityId !== target.identityId ||
        result.source.parentId !== target.parentId))
  )
    return null;
  if (p.pagesRead !== null && p.pagesTotal !== null && p.pagesRead > p.pagesTotal) return null;
  if (p.state !== "unknown" && (result.reasonCode !== null || !result.source || !result.connection))
    return null;
  if (
    (p.state === "unread" && p.pagesRead !== 0) ||
    (p.state === "reading" &&
      (p.pagesRead === null ||
        p.pagesRead === 0 ||
        p.pagesTotal === null ||
        p.pagesRead >= p.pagesTotal))
  )
    return null;
  return result;
}
const preview = base.extend({
  status: z.enum(["ready", "unknown"]),
  previewToken: uuid.nullable(),
  expiresAt: z.iso.datetime().nullable(),
  existingRevision: hash.nullable(),
});
export type ReadingBindingPreview = z.infer<typeof preview>;
export type ReadingBindingView = Omit<ReadingBindingPreview, "previewToken">;
export function readReadingBinding(
  input: unknown,
  selected: ReadingConnection,
  target: ReadingTarget,
  now = Date.now()
): ReadingBindingPreview | null {
  const result = readReadingProgress(input, selected, target),
    parsed = preview.safeParse(input);
  if (!result || !parsed.success) return null;
  const p = parsed.data;
  if (p.status === "ready")
    return p.reasonCode === null &&
      p.source !== null &&
      p.connection !== undefined &&
      p.previewToken !== null &&
      p.expiresAt !== null &&
      Date.parse(p.expiresAt) > now &&
      Date.parse(p.expiresAt) <= now + 605_000
      ? p
      : null;
  return p.reasonCode !== null &&
    p.progress.state === "unknown" &&
    p.previewToken === null &&
    p.expiresAt === null
    ? p
    : null;
}
export function validReadingItemId(kind: ReadingConnection["kind"], value: string): boolean {
  return kind === "kavita"
    ? /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647
    : /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export type ReadingBindingSaved = { integrationId: string; fileAssetId: string; bound: true };
export function isReadingBindingSaved(
  input: unknown,
  integrationId: string,
  fileAssetId: string
): input is ReadingBindingSaved {
  const parsed = z
    .object({ integrationId: uuid, fileAssetId: uuid, bound: z.literal(true) })
    .safeParse(input);
  return (
    parsed.success &&
    parsed.data.integrationId === integrationId &&
    parsed.data.fileAssetId === fileAssetId
  );
}
