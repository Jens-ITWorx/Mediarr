import { z } from "zod";
import { musicCountScopeSchema } from "./music-play-counts.js";
const uuid = z.uuid(),
  count = z.number().int().nonnegative().safe(),
  date = z.iso.datetime(),
  revision = uuid;
export const musicPlaylistScopeSchema = z.union([
  musicCountScopeSchema,
  z.object({ kind: z.literal("library") }).strict(),
]);
export type MusicPlaylistScope = z.infer<typeof musicPlaylistScopeSchema>;
export const musicPlaylistRuleSchema = z
  .object({
    template: z.enum(["recent", "never-played"]),
    scope: musicPlaylistScopeSchema,
    limit: count.min(1).max(100),
    days: count.min(1).max(365),
  })
  .strict();
export type MusicPlaylistRule = z.infer<typeof musicPlaylistRuleSchema>;
export type MusicPlaylistRequest = MusicPlaylistRule & {
  playlistId?: string;
  autoEnabled: boolean;
};
const track = z
  .object({ trackId: uuid, albumId: uuid, editionId: uuid, title: z.string().max(1024) })
  .strict();
const preview = z
  .object({
    status: z.enum(["ready", "held"]),
    previewToken: uuid.nullable(),
    expiresAt: date.nullable(),
    playlistId: uuid,
    title: z.string().max(256),
    rule: musicPlaylistRuleSchema,
    autoEnabled: z.boolean(),
    action: z.enum(["create", "replace"]),
    reasonCodes: z.array(z.string().min(1).max(120)).max(100),
    selection: z
      .object({
        trackCount: count.max(100),
        matchedTracks: count,
        unknownTracks: count,
        capped: z.boolean(),
        complete: z.boolean(),
        totalSizeBytes: count.nullable(),
        observedAtRange: z.object({ oldest: date.nullable(), newest: date.nullable() }).strict(),
      })
      .strict(),
    tracks: z.array(track).max(100),
    currentTrackCount: count,
  })
  .strict();
export type MusicPlaylistPreview = z.infer<typeof preview>;
function sameScope(a: MusicPlaylistScope, b: MusicPlaylistScope): boolean {
  return (
    a.kind === b.kind &&
    (a.kind === "library" ||
      (a.kind === "artist" && b.kind === "artist" && a.artistId === b.artistId) ||
      (a.kind === "album" &&
        b.kind === "album" &&
        a.albumId === b.albumId &&
        a.editionId === b.editionId &&
        a.representationId === b.representationId))
  );
}
export function readMusicPlaylistPreview(
  input: unknown,
  request: MusicPlaylistRequest,
  now = Date.now()
): MusicPlaylistPreview | null {
  const parsed = preview.safeParse(input);
  if (!parsed.success) return null;
  const v = parsed.data;
  if (
    v.rule.template !== request.template ||
    v.rule.limit !== request.limit ||
    v.rule.days !== request.days ||
    !sameScope(v.rule.scope, request.scope) ||
    v.autoEnabled !== request.autoEnabled ||
    (request.playlistId && v.playlistId !== request.playlistId) ||
    (!request.playlistId && v.action !== "create") ||
    v.selection.trackCount !== v.tracks.length ||
    v.selection.trackCount > v.rule.limit ||
    v.selection.matchedTracks < v.tracks.length ||
    new Set(v.tracks.map((t) => t.trackId)).size !== v.tracks.length
  )
    return null;
  if (
    v.status === "ready" &&
    (!v.previewToken ||
      !v.expiresAt ||
      Date.parse(v.expiresAt) <= now ||
      Date.parse(v.expiresAt) > now + 20 * 60000 ||
      v.reasonCodes.length > 0 ||
      !v.selection.complete ||
      v.selection.unknownTracks !== 0)
  )
    return null;
  if (
    v.status === "held" &&
    (v.previewToken !== null || v.expiresAt !== null || v.selection.complete)
  )
    return null;
  return v;
}
const operation = z
  .object({
    id: uuid,
    status: z.string().min(1).max(80),
    phase: z.string().min(1).max(100),
    jobId: uuid.nullable(),
    reasonCode: z.string().max(200).nullable(),
    updatedAt: date,
  })
  .strict();
const status = z
  .object({
    id: uuid,
    integrationId: uuid.nullable(),
    title: z.string().max(256),
    template: z.enum(["recent", "never-played"]),
    status: z.string().min(1).max(80),
    revision,
    autoEnabled: z.boolean(),
    policyRevision: revision,
    operation: operation.nullable(),
  })
  .strict();
export type MusicPlaylistStatus = z.infer<typeof status>;
export function readMusicPlaylistStatus(
  input: unknown,
  id: string,
  integrationId: string
): MusicPlaylistStatus | null {
  const p = status.safeParse(input);
  return p.success &&
    p.data.id === id &&
    (p.data.integrationId === null || p.data.integrationId === integrationId)
    ? p.data
    : null;
}
const list = z
  .object({
    playlists: z
      .array(status.omit({ integrationId: true, operation: true }).extend({ updatedAt: date }))
      .max(50),
    incomplete: z.boolean(),
  })
  .strict();
export function readMusicPlaylists(input: unknown) {
  const p = list.safeParse(input);
  return p.success && new Set(p.data.playlists.map((v) => v.id)).size === p.data.playlists.length
    ? p.data
    : null;
}
export const musicPlaylistAckSchema = z
  .object({ jobId: uuid, playlistId: uuid, operationId: uuid })
  .strict();
export function musicPlaylistBusy(value: MusicPlaylistStatus | null | undefined): boolean {
  return (
    !!value &&
    [value.status, value.operation?.status].some(
      (s) => s === "queued" || s === "dispatching" || s === "running"
    )
  );
}
export function musicPlaylistUncertain(value: MusicPlaylistStatus | null | undefined): boolean {
  return !!value && [value.status, value.operation?.status].includes("uncertain");
}
const account = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    accountId: z
      .string()
      .regex(/^[1-9]\d{0,15}$/)
      .nullable(),
  })
  .strict();
export type PlexMusicAccount = z.infer<typeof account>;
export function readPlexMusicAccount(input: unknown): PlexMusicAccount | null {
  const p = account.safeParse(input);
  return p.success ? p.data : null;
}
