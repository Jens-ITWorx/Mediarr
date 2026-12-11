/** VI066: a match confidence as a level with a shape (filled blocks) and a word, not colour alone. */
export type ConfidenceLevel = "high" | "medium" | "low";

export function confidenceLevel(confidence: number): ConfidenceLevel {
  if (!Number.isFinite(confidence)) return "low";
  if (confidence >= 0.85) return "high";
  if (confidence >= 0.6) return "medium";
  return "low";
}

export function confidenceBlocks(level: ConfidenceLevel): number {
  return level === "high" ? 3 : level === "medium" ? 2 : 1;
}
