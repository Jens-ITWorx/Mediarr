import { t } from "../i18n/messages.js";
import { formatDateTime, formatNumber, formatRelative } from "./format.js";

export interface SubtitleProviderActivityView {
  lastSuccessAt: string | null;
  downloadsLast24h: number;
}

/**
 * ST073: one line about what a provider actually delivered. Absent data (an older server, or a
 * non-admin view) shows nothing; a provider that never delivered says so rather than looking healthy.
 */
export function subtitleProviderActivityLine(
  activity: SubtitleProviderActivityView | undefined,
  now: number = Date.now()
): { text: string; title: string | undefined; never: boolean } | null {
  if (!activity) return null;
  const count = Number.isFinite(activity.downloadsLast24h) ? Math.max(0, activity.downloadsLast24h) : 0;
  const recent = t("subtitleActivity.last24h", { count: formatNumber(count) });
  if (!activity.lastSuccessAt || Number.isNaN(Date.parse(activity.lastSuccessAt)))
    return { text: `${t("subtitleActivity.never")} · ${recent}`, title: undefined, never: true };
  return {
    text: `${t("subtitleActivity.lastSuccess", { when: formatRelative(activity.lastSuccessAt, now) })} · ${recent}`,
    title: formatDateTime(activity.lastSuccessAt),
    never: false,
  };
}
