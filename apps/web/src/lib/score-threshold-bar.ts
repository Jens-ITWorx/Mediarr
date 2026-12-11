/**
 * VI002: a release's custom-format score drawn on one horizontal scale with the profile threshold
 * as a vertical marker. The scale spans every score in the list plus the threshold itself, so the
 * candidates line up and above/below the threshold separates visually.
 */
export interface ScoreThreshold {
  minFormatScore: number;
  cutoffFormatScore: number | null;
}

export interface ScoreBarScale {
  min: number;
  max: number;
}

export interface ScoreBarGeometry {
  /** 0–100: where the score lands on the scale */
  scorePercent: number;
  /** 0–100: where the profile minimum lands */
  thresholdPercent: number;
  /** 0–100: where the upgrade cutoff lands, when the profile has one */
  cutoffPercent: number | null;
  /** at or above the profile minimum */
  meets: boolean;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** One shared scale for the whole list; null when there is nothing honest to draw. */
export function scoreBarScale(
  scores: readonly number[],
  threshold: ScoreThreshold | null | undefined
): ScoreBarScale | null {
  if (!threshold || !finite(threshold.minFormatScore)) return null;
  const values = [
    ...scores.filter(finite),
    threshold.minFormatScore,
    ...(finite(threshold.cutoffFormatScore) ? [threshold.cutoffFormatScore] : []),
    0,
  ];
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) {
    min -= 1;
    max += 1;
  }
  return { min, max };
}

export function scoreBarGeometry(
  score: number,
  threshold: ScoreThreshold | null | undefined,
  scale: ScoreBarScale | null
): ScoreBarGeometry | null {
  if (!threshold || !scale || !finite(score) || scale.max <= scale.min) return null;
  const at = (value: number) =>
    Math.round(Math.min(100, Math.max(0, ((value - scale.min) / (scale.max - scale.min)) * 100)) * 10) / 10;
  return {
    scorePercent: at(score),
    thresholdPercent: at(threshold.minFormatScore),
    cutoffPercent: finite(threshold.cutoffFormatScore) ? at(threshold.cutoffFormatScore) : null,
    meets: score >= threshold.minFormatScore,
  };
}

/** Accept only a well-formed threshold from the server; anything else draws no bar. */
export function validScoreThreshold(value: unknown): ScoreThreshold | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (!finite(raw.minFormatScore)) return undefined;
  if (raw.cutoffFormatScore !== null && !finite(raw.cutoffFormatScore)) return undefined;
  return { minFormatScore: raw.minFormatScore, cutoffFormatScore: raw.cutoffFormatScore as number | null };
}
