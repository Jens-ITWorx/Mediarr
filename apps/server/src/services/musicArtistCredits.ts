import { musicEditionCreditsSchema, type MusicEditionCredits, type MusicTrackFilesSnapshot } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";

/** Exact edition evidence only; library ownership never supplies performer credits. */
export async function readMusicEditionCreditEvidence(
  db: Db,
  scope: { albumId: string; editionId: string }
): Promise<{ status: "unknown" | "invalid" } | { status: "recorded"; evidence: MusicEditionCredits; tracks: Map<string, MusicEditionCredits["tracks"][number]> }> {
  const unknown = { status: "unknown" as const };
  const invalid = { ...unknown, status: "invalid" as const };
  const bounded = (column: string, max: number) => {
    const ref = sql.ref(column);
    const size = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
    return sql<string | null>`case when ${size} <= ${max} then ${ref} else null end`;
  };
  const edition = await db
    .selectFrom("album_editions")
    .select([
      bounded("artist_credits", 1_000_000).as("credits"),
      bounded("external_release_id", 36).as("releaseId"),
      sql<number>`case when artist_credits is null then 0 else 1 end`.as("hasCredits"),
    ])
    .where("id", "=", scope.editionId)
    .where("album_group_identity_id", "=", scope.albumId)
    .executeTakeFirst();
  if (!edition?.hasCredits) return unknown;
  if (typeof edition.credits !== "string") return invalid;
  let input: unknown;
  try {
    input = JSON.parse(edition.credits);
  } catch {
    return invalid;
  }
  const parsed = musicEditionCreditsSchema.safeParse(input);
  if (!parsed.success) return invalid;
  const evidence = parsed.data;
  if (typeof edition.releaseId !== "string" || edition.releaseId.toLowerCase() !== evidence.releaseMbid) return invalid;
  const groups = await db
    .selectFrom("external_aliases")
    .select(bounded("value", 36).as("value"))
    .where("identity_id", "=", scope.albumId)
    .where("provider", "=", "musicbrainz")
    .where("namespace", "=", "album")
    .limit(2)
    .execute();
  if (groups.length !== 1 || typeof groups[0]?.value !== "string" || groups[0].value.toLowerCase() !== evidence.releaseGroupMbid)
    return invalid;
  const tracks = await db
    .selectFrom("tracks")
    .select([
      "id",
      "disc_number",
      "track_number",
      bounded("title", 4000).as("title"),
      bounded("recording_external_id", 36).as("recordingId"),
      sql<number>`case when recording_external_id is null then 0 else 1 end`.as("hasRecording"),
    ])
    .where("album_edition_id", "=", scope.editionId)
    .limit(10_001)
    .execute();
  const byPosition = new Map(
    tracks.map((track) => [`${track.disc_number}:${track.track_number}`, track])
  );
  if (
    tracks.length !== evidence.tracks.length ||
    byPosition.size !== tracks.length ||
    tracks.some(
      (track) =>
        !Number.isSafeInteger(track.disc_number) || !Number.isSafeInteger(track.track_number)
    )
  )
    return invalid;
  const selected = new Map<string, MusicEditionCredits["tracks"][number]>();
  for (const credit of evidence.tracks) {
    const track = byPosition.get(`${credit.disc}:${credit.track}`);
    if (
      !track ||
      track.title !== credit.title ||
      (track.hasRecording && typeof track.recordingId !== "string") ||
      (track.recordingId?.toLowerCase() ?? null) !== credit.recordingId
    )
      return invalid;
    selected.set(track.id, credit);
  }
  return { status: "recorded", evidence, tracks: selected };
}

/** The same complete edition proof supplies a single-track view or a bounded batch. */
export async function readMusicTrackArtistCredits(
  db: Db,
  scope: { albumId: string; editionId: string; trackId: string }
): Promise<NonNullable<MusicTrackFilesSnapshot["artistCredits"]>> {
  const result = await readMusicEditionCreditEvidence(db, scope);
  return musicTrackArtistCreditsFromEvidence(result, scope.trackId);
}
export function musicTrackArtistCreditsFromEvidence(
  result: Awaited<ReturnType<typeof readMusicEditionCreditEvidence>>,
  trackId: string
): NonNullable<MusicTrackFilesSnapshot["artistCredits"]> {
  if (result.status !== "recorded") return { status: result.status, release: null, track: null };
  const selected = result.tracks.get(trackId);
  return selected ? { status: "recorded", release: result.evidence.release, track: selected.credits }
    : { status: "invalid", release: null, track: null };
}
