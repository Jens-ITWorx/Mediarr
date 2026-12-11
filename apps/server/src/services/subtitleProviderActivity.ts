import { sql, type Db } from "@mediarr/database";

export interface SubtitleProviderActivity {
  /** the most recent subtitle this provider actually delivered; null = none recorded */
  lastSuccessAt: string | null;
  /** subtitles this provider delivered in the 24 hours before `now` */
  downloadsLast24h: number;
}

/**
 * ST073: per provider, the last subtitle it actually delivered and how many it delivered in the last
 * 24 hours, from the recorded downloaded artifacts. A provider without any record is absent from the
 * map: the caller shows "nothing recorded", never a made-up success.
 */
export async function subtitleProviderActivity(
  db: Db,
  now: Date = new Date()
): Promise<Map<string, SubtitleProviderActivity>> {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const rows = await db
    .selectFrom("subtitle_artifacts")
    .select([
      "provider",
      sql<string | null>`max(created_at)`.as("last_success_at"),
      sql<number>`sum(case when created_at >= ${since} then 1 else 0 end)`.as("recent"),
    ])
    .where("origin", "=", "downloaded")
    .where("provider", "is not", null)
    .groupBy("provider")
    .execute();
  const activity = new Map<string, SubtitleProviderActivity>();
  for (const row of rows) {
    if (!row.provider) continue;
    const last = row.last_success_at as string | Date | null;
    activity.set(row.provider, {
      lastSuccessAt: last instanceof Date ? last.toISOString() : (last ?? null),
      downloadsLast24h: Number(row.recent ?? 0),
    });
  }
  return activity;
}
