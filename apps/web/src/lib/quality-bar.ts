/**
 * VI042 — the segments of the thin quality bar above the movie grid: one per resolution tier with
 * a count, its share of the bar, and the filter a click applies. Empty tiers are dropped; a library
 * with no recorded quality shows no bar at all.
 */
export const QUALITY_TIERS = ["2160p", "1080p", "720p", "sd"] as const;
export type QualityTier = (typeof QUALITY_TIERS)[number];

export interface QualitySegment {
  tier: QualityTier;
  count: number;
  /** percentage of the bar, 0–100, summing to 100 across segments */
  share: number;
  filter: `quality-${QualityTier}`;
}

export function qualitySegments(buckets: Record<string, number> | undefined): QualitySegment[] {
  if (!buckets) return [];
  const present = QUALITY_TIERS.map((tier) => ({ tier, count: buckets[tier] ?? 0 })).filter(
    (s) => s.count > 0
  );
  const total = present.reduce((sum, s) => sum + s.count, 0);
  if (total === 0) return [];
  return present.map((s) => ({
    ...s,
    share: (s.count / total) * 100,
    filter: `quality-${s.tier}` as const,
  }));
}
