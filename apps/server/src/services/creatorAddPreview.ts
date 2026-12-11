import { resolveGenericSourceUrl, resolveYouTubeUrl } from "@mediarr/creator";
import { sql, type Db } from "@mediarr/database";

/**
 * OM118 — before subscribing: the channel's latest videos and an estimate of disk space per month.
 * The estimate is measured, never assumed: bytes per second of video come from this library's own
 * downloaded web media, and the upload rate and length from the channel's latest videos. Without
 * either basis there is no estimate.
 */
export const PREVIEW_ITEM_LIMIT = 10;
const DAY_MS = 86_400_000;
const MONTH_DAYS = 30.44;

/** The listing locator the subscription would use, or null when the URL is not a source. */
export function creatorPreviewLocator(url: string): string | null {
  const resolved = resolveYouTubeUrl(url);
  if (resolved.type === "unknown") return resolveGenericSourceUrl(url)?.locator ?? null;
  if (resolved.type === "video") return null;
  if (resolved.channelId) return `https://www.youtube.com/channel/${encodeURIComponent(resolved.channelId)}`;
  if (resolved.playlistId) return `https://www.youtube.com/playlist?list=${encodeURIComponent(resolved.playlistId)}`;
  if (resolved.handle?.startsWith("@")) return `https://www.youtube.com/${resolved.handle}`;
  return url.trim() || null;
}

export interface PreviewItem {
  title: string;
  publishedAt: string | null;
  durationSeconds: number | null;
}

export interface MonthlyEstimate {
  videosPerMonth: number | null;
  averageSeconds: number | null;
  bytesPerMonth: number | null;
  basisVideos: number;
}

/** Videos per month from the dated items' span (at least a week), and the measured monthly size. */
export function monthlyEstimate(
  items: readonly PreviewItem[],
  rate: { bytesPerSecond: number | null; basisVideos: number },
  now: number
): MonthlyEstimate {
  const dated = items
    .map((item) => (item.publishedAt ? Date.parse(item.publishedAt) : Number.NaN))
    .filter((time) => Number.isFinite(time) && time <= now);
  let videosPerMonth: number | null = null;
  if (dated.length >= 2) {
    const spanDays = Math.max(7, (now - Math.min(...dated)) / DAY_MS);
    videosPerMonth = (dated.length / spanDays) * MONTH_DAYS;
  }
  const durations = items
    .map((item) => item.durationSeconds)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  const averageSeconds = durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null;
  const bytesPerMonth =
    videosPerMonth !== null && averageSeconds !== null && rate.bytesPerSecond !== null
      ? Math.round(videosPerMonth * averageSeconds * rate.bytesPerSecond)
      : null;
  return {
    videosPerMonth: videosPerMonth === null ? null : Math.round(videosPerMonth * 10) / 10,
    averageSeconds: averageSeconds === null ? null : Math.round(averageSeconds),
    bytesPerMonth,
    basisVideos: rate.basisVideos,
  };
}

/** Measured bytes per second over this library's downloaded web media with a known length. */
export async function measuredCreatorBytesPerSecond(
  db: Db
): Promise<{ bytesPerSecond: number | null; basisVideos: number }> {
  const row = await db
    .selectFrom("creator_media as m")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .where("m.duration_seconds", ">", 0)
    .where("f.missing_since", "is", null)
    .where("f.size_bytes", ">", 0)
    .select([
      sql<number>`count(*)`.as("videos"),
      sql<number>`coalesce(sum(f.size_bytes), 0)`.as("bytes"),
      sql<number>`coalesce(sum(m.duration_seconds), 0)`.as("seconds"),
    ])
    .executeTakeFirst();
  const videos = Number(row?.videos ?? 0);
  const bytes = Number(row?.bytes ?? 0);
  const seconds = Number(row?.seconds ?? 0);
  return videos >= 3 && seconds > 0 && bytes > 0
    ? { bytesPerSecond: bytes / seconds, basisVideos: videos }
    : { bytesPerSecond: null, basisVideos: videos };
}
