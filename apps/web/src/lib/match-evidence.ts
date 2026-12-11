import { t } from "../i18n/messages.js";

export type EvidenceStrength = "strong" | "medium" | "weak";

/**
 * OP108: one "why this match" signal as a short bar with a word. The analyzer weighs each signal
 * (title, year, duration, hash, …); a signal without a weight (an operator's own choice, an older
 * server) gets no bar rather than an invented strength.
 */
export function evidenceStrength(
  weight: number | null | undefined
): { strength: EvidenceStrength; word: string; widthPercent: number } | null {
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) return null;
  const strength: EvidenceStrength = weight >= 0.3 ? "strong" : weight >= 0.15 ? "medium" : "weak";
  return {
    strength,
    word: t(`matchEvidence.${strength}`),
    widthPercent: strength === "strong" ? 100 : strength === "medium" ? 60 : 30,
  };
}
