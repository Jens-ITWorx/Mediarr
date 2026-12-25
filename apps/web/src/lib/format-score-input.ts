import { parseMatrixScore } from "./format-score-matrix.js";

/**
 * A custom-format score field keeps what the operator types, so "-" on the way to "-10" is not
 * swallowed into 0 (Number("-") is NaN, and a number field drops it). Only a complete number
 * reaches the draft; an incomplete one blocks saving until it is fixed.
 */
export function scoreFieldText(texts: Readonly<Record<string, string>>, formatId: string, stored: number | undefined): string {
  return Object.prototype.hasOwnProperty.call(texts, formatId) ? texts[formatId]! : String(stored ?? 0);
}

/** The score a typed text stands for, or null while it is empty or incomplete. */
export function typedScore(text: string): number | null {
  return parseMatrixScore(text.trim());
}

export function invalidScoreFields(texts: Readonly<Record<string, string>>): string[] {
  return Object.entries(texts)
    .filter(([, text]) => typedScore(text) === null)
    .map(([formatId]) => formatId);
}
