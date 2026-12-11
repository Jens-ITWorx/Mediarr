import type { Db } from "@mediarr/database";
import type { MediaServerLiveSession } from "@mediarr/integrations";

/**
 * FE051: files that keep transcoding. Every time the live-session view is read, the transcodes the
 * media server reports are kept (one per file per six-hour window). A file seen on two or more
 * windows is listed with the causes the server named. Nothing here calls a server or changes media;
 * the "find a compatible version" step is the title's own search in Mediarr.
 */

export type TranscodeCause = "video-codec" | "audio-codec" | "burned-subtitle" | "bitrate" | "container" | "unknown";

const DAY = 86_400_000;
export const TRANSCODE_WINDOW_DAYS = 90;
const RETAIN_DAYS = 120;
const MAX_ROWS = 5000;

/** The causes of one transcode, from the server's reason codes and stream decisions. */
export function transcodeCauses(
  session: Pick<MediaServerLiveSession, "reasons" | "video" | "audio" | "subtitlesBurnedIn">
): TranscodeCause[] {
  const causes = new Set<TranscodeCause>();
  for (const reason of session.reasons) {
    if (/bitrate/i.test(reason)) causes.add("bitrate");
    else if (/subtitle/i.test(reason)) causes.add("burned-subtitle");
    else if (/container/i.test(reason)) causes.add("container");
    else if (/video|refframes|anamorphic|interlaced/i.test(reason)) causes.add("video-codec");
    else if (/audio/i.test(reason)) causes.add("audio-codec");
  }
  if (session.subtitlesBurnedIn) causes.add("burned-subtitle");
  if (session.video?.transcoded && !causes.has("bitrate")) causes.add("video-codec");
  if (session.audio?.transcoded) causes.add("audio-codec");
  if (causes.size === 0) causes.add("unknown");
  return [...causes].sort();
}

/** The six-hour window an observation falls in (UTC). */
export function transcodeBucket(at: Date): string {
  const hour = Math.floor(at.getUTCHours() / 6) * 6;
  return `${at.toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}`;
}

export interface ObservedTranscode {
  localPath: string;
  title: string | null;
  causes: TranscodeCause[];
  videoFrom: string | null;
  audioFrom: string | null;
}

/** Store the transcodes of one read. The caller authorizes the write first. */
export async function recordTranscodeObservations(
  db: Db,
  integrationId: string,
  observed: readonly ObservedTranscode[],
  now = new Date()
): Promise<number> {
  const bucket = transcodeBucket(now);
  const at = now.toISOString();
  let written = 0;
  for (const entry of observed.slice(0, 50)) {
    const result = await db
      .insertInto("transcode_observations")
      .values({
        integration_id: integrationId,
        local_path: entry.localPath.slice(0, 4096),
        bucket,
        title: entry.title?.slice(0, 300) ?? null,
        causes: JSON.stringify(entry.causes),
        video_from: entry.videoFrom?.slice(0, 40) ?? null,
        audio_from: entry.audioFrom?.slice(0, 40) ?? null,
        observed_at: at,
      })
      .onConflict((conflict) => conflict.columns(["integration_id", "local_path", "bucket"]).doNothing())
      .executeTakeFirst();
    written += Number(result.numInsertedOrUpdatedRows ?? 0);
  }
  await db
    .deleteFrom("transcode_observations")
    .where("observed_at", "<", new Date(now.getTime() - RETAIN_DAYS * DAY).toISOString())
    .execute();
  return written;
}

export interface TranscodeProblem {
  /** opaque key for list rendering; not a path */
  key: string;
  title: string | null;
  times: number;
  lastSeen: string;
  causes: { cause: TranscodeCause; times: number }[];
  videoFrom: string | null;
  audioFrom: string | null;
  /** the Mediarr title that owns the file, when known */
  owner: { kind: "movie" | "series"; id: string } | null;
}

const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
const under = (target: string, root: string) => target === root || target.startsWith(`${root}/`);

async function ownerOfPath(db: Db, path: string): Promise<TranscodeProblem["owner"]> {
  const file = await db.selectFrom("file_assets").select("id").where("path", "=", path).executeTakeFirst();
  return file ? ownerOfFileAsset(db, file.id) : null;
}

/** The movie or series a file belongs to (edition, representation or episode mapping). */
export async function ownerOfFileAsset(db: Db, fileAssetId: string): Promise<{ kind: "movie" | "series"; id: string } | null> {
  const file = { id: fileAssetId };
  const movie =
    (await db
      .selectFrom("movie_edition_files as f")
      .innerJoin("movie_editions as e", "e.id", "f.edition_id")
      .select("e.movie_identity_id as id")
      .where("f.file_asset_id", "=", file.id)
      .executeTakeFirst()) ??
    (await db
      .selectFrom("movie_representation_files as f")
      .innerJoin("movie_representations as r", "r.id", "f.representation_id")
      .innerJoin("movie_editions as e", "e.id", "r.edition_id")
      .select("e.movie_identity_id as id")
      .where("f.file_asset_id", "=", file.id)
      .executeTakeFirst());
  if (movie) return { kind: "movie", id: movie.id };
  const episode =
    (await db
      .selectFrom("episode_file_mappings as f")
      .innerJoin("episodes as e", "e.identity_id", "f.episode_identity_id")
      .select("e.series_identity_id as id")
      .where("f.file_asset_id", "=", file.id)
      .executeTakeFirst()) ??
    (await db
      .selectFrom("episode_representation_files as f")
      .innerJoin("episode_representations as r", "r.id", "f.representation_id")
      .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
      .select("e.series_identity_id as id")
      .where("f.file_asset_id", "=", file.id)
      .executeTakeFirst());
  return episode ? { kind: "series", id: episode.id } : null;
}

/** Files seen transcoding on `minTimes` or more windows within the last 90 days, most frequent first. */
export async function listTranscodeProblems(
  db: Db,
  options: { adult: boolean; adultRoots: readonly string[]; minTimes?: number; now?: Date }
): Promise<{ version: 1; windowDays: number; observations: number; problems: TranscodeProblem[] }> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - TRANSCODE_WINDOW_DAYS * DAY).toISOString();
  const rows = await db
    .selectFrom("transcode_observations")
    .selectAll()
    .where("observed_at", ">=", since)
    .orderBy("observed_at", "desc")
    .limit(MAX_ROWS)
    .execute();
  const roots = options.adultRoots.map(norm);
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const path = norm(row.local_path);
    if (!options.adult && roots.some((root) => under(path, root))) continue;
    const list = groups.get(path) ?? [];
    list.push(row);
    groups.set(path, list);
  }
  const minTimes = options.minTimes ?? 2;
  const problems: TranscodeProblem[] = [];
  let index = 0;
  for (const [path, list] of groups) {
    const windows = new Set(list.map((row) => row.bucket));
    if (windows.size < minTimes) continue;
    const counts = new Map<TranscodeCause, number>();
    for (const row of list) {
      let causes: unknown;
      try {
        causes = JSON.parse(row.causes);
      } catch {
        causes = ["unknown"];
      }
      for (const cause of Array.isArray(causes) ? causes : ["unknown"])
        if (typeof cause === "string") counts.set(cause as TranscodeCause, (counts.get(cause as TranscodeCause) ?? 0) + 1);
    }
    const latest = list[0]!;
    problems.push({
      key: `p${index++}`,
      title: latest.title,
      times: windows.size,
      lastSeen: latest.observed_at,
      causes: [...counts].map(([cause, times]) => ({ cause, times })).sort((a, b) => b.times - a.times),
      videoFrom: latest.video_from,
      audioFrom: latest.audio_from,
      owner: await ownerOfPath(db, path),
    });
  }
  problems.sort((a, b) => b.times - a.times || b.lastSeen.localeCompare(a.lastSeen));
  return { version: 1, windowDays: TRANSCODE_WINDOW_DAYS, observations: rows.length, problems: problems.slice(0, 100) };
}
