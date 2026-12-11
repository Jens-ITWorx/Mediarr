import { t } from "../i18n/messages.js";
import { formatDateTime, formatNumber } from "./format.js";

export interface ImportListOutcomeView {
  at: string;
  added: number;
  existing: number;
  skipped: number;
}

const valid = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/**
 * ST061: "Last result (date): 3 new · 40 already present · 2 left out". An absent or malformed
 * outcome (older server, no recorded run) shows nothing rather than a reassuring zero.
 */
export function importListOutcomeText(outcome: ImportListOutcomeView | null | undefined): string | null {
  if (!outcome || Number.isNaN(Date.parse(outcome.at))) return null;
  if (!valid(outcome.added) || !valid(outcome.existing) || !valid(outcome.skipped)) return null;
  return t("importListOutcome.summary", {
    when: formatDateTime(outcome.at),
    added: formatNumber(outcome.added),
    existing: formatNumber(outcome.existing),
    skipped: formatNumber(outcome.skipped),
  });
}
