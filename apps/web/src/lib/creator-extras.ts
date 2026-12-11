import { t } from "../i18n/messages.js";

/** OM120: what a creator source keeps next to each download. */
export interface CreatorExtras {
  subtitles: boolean;
  description: boolean;
}

export function readCreatorExtras(value: unknown): CreatorExtras {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return { subtitles: raw.subtitles === true, description: raw.description === true };
}

/** One line for the subscription row: chapters always, plus the chosen extras. */
export function creatorExtrasSummary(extras: CreatorExtras): string {
  const kept = [t("creatorExtras.chapters")];
  if (extras.subtitles) kept.push(t("creatorExtras.subtitles"));
  if (extras.description) kept.push(t("creatorExtras.description"));
  return t("creatorExtras.summary", { list: kept.join(", ") });
}
