/**
 * ST033/ST034: the library's real file sizes for one quality, as the server reports them (sorted
 * values, possibly an even sample of a larger library).
 */
export interface QualitySizeSummary {
  files: number;
  gib: number[];
  mibPerMinute: number[];
  withoutDuration: number;
  sampled: boolean;
}

export type SizeUnit = "GiB" | "MiB/min";

export const valuesFor = (summary: QualitySizeSummary, unit: SizeUnit) =>
  unit === "GiB" ? summary.gib : summary.mibPerMinute;

/**
 * Equal-width bins from 0 to `axisMax` (the slider's range); values beyond it land in the last
 * bin so a huge outlier is never silently dropped from the picture.
 */
export function histogram(values: readonly number[], axisMax: number, bins = 24): number[] {
  const counts = Array.from({ length: bins }, () => 0);
  if (axisMax <= 0) return counts;
  for (const value of values) {
    if (!Number.isFinite(value) || value < 0) continue;
    const index = Math.min(bins - 1, Math.floor((value / axisMax) * bins));
    counts[index]!++;
  }
  return counts;
}

/** The value below which `fraction` of the files lie (values must be sorted ascending). */
export function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))));
  return sorted[index]!;
}

export interface OutsideCount {
  below: number;
  above: number;
  /** true when the counts are scaled up from a sample */
  estimated: boolean;
}

/** How many files a range puts outside it, scaled to the real file count when sampled. */
export function countOutside(
  summary: QualitySizeSummary,
  unit: SizeUnit,
  min: number | null | undefined,
  max: number | null | undefined
): OutsideCount {
  const values = valuesFor(summary, unit);
  let below = 0;
  let above = 0;
  for (const value of values) {
    if (max != null && value > max) above++;
    else if (min != null && value < min) below++;
  }
  const real = unit === "GiB" ? summary.files : summary.files - summary.withoutDuration;
  if (summary.sampled && values.length > 0 && real > values.length) {
    const scale = real / values.length;
    return { below: Math.round(below * scale), above: Math.round(above * scale), estimated: true };
  }
  return { below, above, estimated: false };
}

/**
 * ST034: what a change of one quality's range does to the existing files, compared with the saved
 * range. Only growth is reported: files that newly fall outside.
 */
export function newlyOutside(
  summary: QualitySizeSummary,
  unit: SizeUnit,
  saved: { unit: SizeUnit; min: number | null; max: number | null },
  next: { min: number | null; max: number | null }
): OutsideCount | null {
  if (saved.unit === unit && saved.min === next.min && saved.max === next.max) return null;
  const now = countOutside(summary, unit, next.min, next.max);
  const before =
    saved.unit === unit ? countOutside(summary, unit, saved.min, saved.max) : { below: 0, above: 0, estimated: false };
  const below = Math.max(0, now.below - before.below);
  const above = Math.max(0, now.above - before.above);
  return below === 0 && above === 0 ? null : { below, above, estimated: now.estimated };
}
