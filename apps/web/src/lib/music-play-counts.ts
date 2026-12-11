import { z } from "zod";
const uuid = z.uuid(),
  count = z.number().int().nonnegative().safe(),
  date = z.iso.datetime(),
  hash = z.string().regex(/^[a-f0-9]{64}$/);
export const musicCountScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("artist"), artistId: uuid }).strict(),
  z
    .object({
      kind: z.literal("album"),
      albumId: uuid,
      editionId: uuid,
      representationId: uuid.optional(),
    })
    .strict(),
]);
export type MusicCountScope = z.infer<typeof musicCountScopeSchema>;
const connection = z.object({
  id: uuid,
  kind: z.enum(["plex", "navidrome"]),
  name: z.string().min(1).max(512),
});
export type MusicCountConnection = z.infer<typeof connection>;
export function readMusicCountConnections(input: unknown) {
  const p = z
    .object({ connections: z.array(connection).max(100), incomplete: z.boolean() })
    .safeParse(input);
  return p.success &&
    new Set(p.data.connections.map((row) => row.id)).size === p.data.connections.length
    ? p.data
    : null;
}
const track = z.object({
  trackId: uuid,
  albumId: uuid,
  editionId: uuid,
  fileAssetId: uuid.nullable(),
  title: z.string().max(1024),
  playCount: count.nullable(),
  lastPlayedAt: date.nullable(),
  observedAt: date.nullable(),
  reasonCode: z.string().min(1).max(200).nullable(),
});
export type MusicCountTrack = z.infer<typeof track>;
const album = z.object({
  albumId: uuid,
  editionId: uuid.nullable(),
  title: z.string().max(1024),
  totalTracks: count,
  knownTracks: count,
  totalPlayCount: count.nullable(),
  neverPlayed: z.boolean().nullable(),
});
const coverage = z.object({
  integrationId: uuid,
  scope: musicCountScopeSchema,
  coverage: z.object({
    totalTracks: count.max(5000),
    knownTracks: count,
    unknownTracks: count,
    unresolvedAlbums: count,
    incomplete: z.boolean(),
    complete: z.boolean(),
  }),
  observedAtRange: z.object({ oldest: date.nullable(), newest: date.nullable() }),
  totalPlayCount: count.nullable(),
  neverPlayed: z.boolean().nullable(),
  neverPlayedTracks: z.array(track).max(25),
  mostPlayedTracks: z.array(track).max(25),
  rankingComplete: z.boolean(),
  tracks: z.object({
    items: z.array(track).max(100),
    offset: count.max(5000),
    limit: count.min(1).max(100),
    total: count.max(5000),
  }),
  albums: z.object({
    items: z.array(album).max(50),
    total: count.max(1000),
    incomplete: z.boolean(),
  }),
  refreshing: z.boolean(),
});
export type MusicCountCoverage = z.infer<typeof coverage>;
export function sameMusicCountScope(a: MusicCountScope, b: MusicCountScope) {
  return (
    a.kind === b.kind &&
    (a.kind === "artist" && b.kind === "artist"
      ? a.artistId === b.artistId
      : a.kind === "album" &&
        b.kind === "album" &&
        a.albumId === b.albumId &&
        a.editionId === b.editionId &&
        a.representationId === b.representationId)
  );
}
function currentCounter(row: MusicCountTrack, now: number) {
  return row.playCount === null
    ? true
    : row.reasonCode === null &&
        row.fileAssetId !== null &&
        row.observedAt !== null &&
        Date.parse(row.observedAt) <= now + 30000 &&
        Date.parse(row.observedAt) >= now - 86400000;
}
export function readMusicCountCoverage(
  input: unknown,
  integrationId: string,
  scope: MusicCountScope,
  offset: number,
  limit = 50,
  now = Date.now()
): MusicCountCoverage | null {
  const p = coverage.safeParse(input);
  if (!p.success) return null;
  const v = p.data,
    c = v.coverage,
    page = v.tracks;
  if (
    v.integrationId !== integrationId ||
    !sameMusicCountScope(v.scope, scope) ||
    page.offset !== offset ||
    page.limit !== limit ||
    page.total !== c.totalTracks ||
    c.knownTracks + c.unknownTracks !== c.totalTracks ||
    page.items.length !== Math.min(limit, Math.max(0, page.total - offset))
  )
    return null;
  if (
    c.complete !==
      (c.totalTracks > 0 && !c.incomplete && c.unresolvedAlbums === 0 && c.unknownTracks === 0) ||
    v.rankingComplete !== c.complete ||
    (!c.complete && (v.totalPlayCount !== null || v.neverPlayed !== null)) ||
    v.neverPlayed !== (v.totalPlayCount === null ? null : v.totalPlayCount === 0)
  )
    return null;
  if (
    new Set(page.items.map((row) => row.trackId)).size !== page.items.length ||
    [...page.items, ...v.neverPlayedTracks, ...v.mostPlayedTracks].some(
      (row) =>
        !currentCounter(row, now) ||
        (scope.kind === "album" &&
          (row.albumId !== scope.albumId || row.editionId !== scope.editionId))
    ) ||
    v.neverPlayedTracks.some((row) => row.playCount !== 0) ||
    v.mostPlayedTracks.some((row) => row.playCount === null || row.playCount === 0)
  )
    return null;
  if (
    v.albums.items.some(
      (row) =>
        row.knownTracks > row.totalTracks ||
        row.neverPlayed !== (row.totalPlayCount === null ? null : row.totalPlayCount === 0)
    ) ||
    v.albums.items.length !== Math.min(50, v.albums.total) ||
    v.albums.incomplete !== v.albums.total > 50
  )
    return null;
  if (
    c.knownTracks > 0 &&
    (!v.observedAtRange.oldest ||
      !v.observedAtRange.newest ||
      Date.parse(v.observedAtRange.oldest) < now - 86400000 ||
      Date.parse(v.observedAtRange.newest) > now + 30000)
  )
    return null;
  if (
    (v.observedAtRange.oldest === null) !== (v.observedAtRange.newest === null) ||
    (v.observedAtRange.oldest !== null &&
      Date.parse(v.observedAtRange.oldest) > Date.parse(v.observedAtRange.newest!))
  )
    return null;
  return v;
}
const owner = z.object({
  domain: z.literal("music"),
  identityId: uuid,
  parentId: uuid,
  editionId: uuid,
  artistId: uuid,
  representationId: uuid.nullable(),
});
const progress = z.object({
  playCount: count.nullable(),
  countEvidence: z.enum(["reported", "navidrome-0.64.2-zero", "unknown"]),
  lastPlayedAt: date.nullable(),
  observedAt: date,
});
const facts = z.object({
  integrationId: uuid,
  fileAssetId: uuid,
  reasonCode: z.string().min(1).max(200).nullable(),
  source: owner.nullable(),
  connection: connection.omit({ id: true }).optional(),
  progress,
});
export type MusicCountFacts = z.infer<typeof facts>;
export type MusicCountFileTarget = {
  fileAssetId: string;
  trackId: string;
  albumId: string;
  editionId: string;
  title: string;
};
export function readMusicCountFacts(
  input: unknown,
  selected: MusicCountConnection,
  target: MusicCountFileTarget
) {
  const p = facts.safeParse(input);
  if (!p.success) return null;
  const v = p.data,
    count = v.progress.playCount;
  if (
    v.integrationId !== selected.id ||
    v.fileAssetId !== target.fileAssetId ||
    (v.connection && v.connection.kind !== selected.kind) ||
    (v.source &&
      (v.source.identityId !== target.trackId ||
        v.source.parentId !== target.albumId ||
        v.source.editionId !== target.editionId))
  )
    return null;
  if (
    count !== null &&
    (v.reasonCode !== null ||
      !v.source ||
      !v.connection ||
      v.progress.countEvidence === "unknown" ||
      (v.progress.countEvidence === "navidrome-0.64.2-zero" &&
        (count !== 0 || selected.kind !== "navidrome")))
  )
    return null;
  if (count === null && v.progress.countEvidence !== "unknown") return null;
  return v;
}
const binding = facts.extend({
  status: z.enum(["ready", "unknown"]),
  previewToken: uuid.nullable(),
  expiresAt: date.nullable(),
  existingRevision: hash.nullable(),
});
export type MusicCountBindingView = Omit<z.infer<typeof binding>, "previewToken">;
export function readMusicCountBinding(
  input: unknown,
  selected: MusicCountConnection,
  target: MusicCountFileTarget,
  now = Date.now()
) {
  const v = readMusicCountFacts(input, selected, target),
    p = binding.safeParse(input);
  if (!v || !p.success) return null;
  const result = p.data;
  if (result.status === "ready")
    return result.reasonCode === null &&
      result.source &&
      result.connection &&
      result.previewToken &&
      result.expiresAt &&
      Date.parse(result.expiresAt) > now &&
      Date.parse(result.expiresAt) <= now + 605000
      ? result
      : null;
  return result.reasonCode !== null &&
    result.progress.playCount === null &&
    result.previewToken === null &&
    result.expiresAt === null
    ? result
    : null;
}
export function validMusicCountRemoteId(value: string) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export function readMusicRefreshStatus(input: unknown) {
  const p = z
    .object({
      refreshing: z.boolean(),
      jobId: uuid.nullable(),
      status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]).nullable(),
    })
    .safeParse(input);
  return p.success &&
    (!p.data.refreshing ||
      (p.data.jobId !== null && ["queued", "running"].includes(p.data.status ?? "")))
    ? p.data
    : null;
}
export function musicCountJobAck(input: unknown): input is { jobId: string } {
  return z.object({ jobId: uuid }).safeParse(input).success;
}
