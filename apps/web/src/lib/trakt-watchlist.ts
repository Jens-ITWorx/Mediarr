import { z } from "zod";
import { wantedSourceSchema } from "@mediarr/contracts/requests/wanted";
const uuid = z.uuid(),
  date = z.iso.datetime();
const policy = z
  .object({
    revision: uuid.nullable(),
    incomingEnabled: z.boolean(),
    outgoingEnabled: z.boolean(),
    enabledAt: date.nullable(),
    updatedAt: date.nullable(),
    movieSourceId: uuid.nullable(),
    seriesSourceId: uuid.nullable(),
  })
  .strict();
export type TraktWatchlistPolicy = z.infer<typeof policy>;
const operation = z
  .object({
    id: uuid,
    identityId: uuid,
    kind: z.enum(["movie", "series"]),
    status: z.enum(["queued", "dispatching", "completed", "needs_review", "uncertain"]),
    reasonCode: z.string().max(200).nullable(),
    createdAt: date,
    updatedAt: date,
    jobId: uuid.nullable(),
  })
  .strict();
const status = policy
  .extend({ operations: z.array(operation).max(50), incomplete: z.boolean() })
  .strict();
export type TraktWatchlistStatus = z.infer<typeof status>;
function coherent(value: TraktWatchlistPolicy): boolean {
  return (
    value.revision !== null ||
    (!value.incomingEnabled &&
      !value.outgoingEnabled &&
      value.enabledAt === null &&
      value.updatedAt === null &&
      value.movieSourceId === null &&
      value.seriesSourceId === null)
  );
}
export function readTraktWatchlist(input: unknown): TraktWatchlistStatus | null {
  const p = status.safeParse(input);
  return p.success &&
    coherent(p.data) &&
    new Set(p.data.operations.map((row) => row.id)).size === p.data.operations.length
    ? p.data
    : null;
}
const preview = policy
  .extend({ previewToken: uuid, expiresAt: date, accountChanged: z.boolean() })
  .strict();
export type TraktWatchlistPreview = z.infer<typeof preview>;
export function readTraktWatchlistPreview(
  input: unknown,
  revision: string | null,
  now = Date.now()
): TraktWatchlistPreview | null {
  const p = preview.safeParse(input);
  return p.success &&
    coherent(p.data) &&
    p.data.revision === revision &&
    Date.parse(p.data.expiresAt) > now &&
    Date.parse(p.data.expiresAt) <= now + 20 * 60000
    ? p.data
    : null;
}
export function traktWatchlistRequest(
  saved: TraktWatchlistPolicy,
  flags: { incomingEnabled: boolean; outgoingEnabled: boolean },
  previewToken: string | null
) {
  const enabled = flags.incomingEnabled || flags.outgoingEnabled;
  if ((enabled && !uuid.safeParse(previewToken).success) || (!enabled && saved.revision === null))
    return null;
  return {
    expectedRevision: saved.revision,
    ...flags,
    ...(enabled && previewToken ? { previewToken } : {}),
  };
}
export function isTraktWatchlistSaved(
  input: unknown,
  oldRevision: string | null,
  flags: { incomingEnabled: boolean; outgoingEnabled: boolean }
): input is TraktWatchlistPolicy {
  const p = policy.safeParse(input);
  return (
    p.success &&
    coherent(p.data) &&
    p.data.revision !== null &&
    p.data.revision !== oldRevision &&
    p.data.incomingEnabled === flags.incomingEnabled &&
    p.data.outgoingEnabled === flags.outgoingEnabled
  );
}
export function traktWatchlistHasWork(value: TraktWatchlistStatus | undefined): boolean {
  return (
    value?.operations.some((row) => row.status === "queued" || row.status === "dispatching") ===
    true
  );
}
/** One representative historical source is sufficient; unknown future source kinds grant nothing. */
export function wantedTraktSource(input: unknown) {
  if (!Array.isArray(input)) return null;
  for (const raw of input.slice(0, 16)) {
    const parsed = wantedSourceSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
  }
  return null;
}
