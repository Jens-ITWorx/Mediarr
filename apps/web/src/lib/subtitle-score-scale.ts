import { t, type MessageKey } from "../i18n/messages.js";

/**
 * ST076: what a subtitle score means. These are the typical totals of the points in
 * packages/subtitles/src/scoring.ts (hash 100, exact release 60, group 25, episode 20, shared
 * release words up to 15, provider priority up to 10); keep them in step when the weights change.
 */
const TIERS: ReadonlyArray<{ label: MessageKey; points: number }> = [
  { label: "subtitleScale.hash", points: 110 },
  { label: "subtitleScale.exact", points: 70 },
  { label: "subtitleScale.groupEpisode", points: 55 },
  { label: "subtitleScale.titleOnly", points: 15 },
];

export interface ScaleRow {
  label: string;
  points: number;
  /** Whether a subtitle of this kind clears the minimum. */
  passes: boolean;
}

export function subtitleScoreScale(minScore: string): ScaleRow[] {
  const minimum = Number(minScore);
  const floor = Number.isFinite(minimum) && minScore.trim() !== "" ? minimum : 0;
  return TIERS.map((tier) => ({ label: t(tier.label), points: tier.points, passes: tier.points >= floor }));
}
