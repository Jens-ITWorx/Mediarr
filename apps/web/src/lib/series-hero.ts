import { t } from "../i18n/messages.js";

/**
 * FS104: the broadcaster and the run state of a series in the hero ("HBO · Ended"). The provider's
 * status words become plain ones; an unknown status is left out rather than shown raw.
 */
const STATUS_KEY: Record<string, string> = {
  "returning series": "seriesHero.status.running",
  "in production": "seriesHero.status.inProduction",
  planned: "seriesHero.status.planned",
  pilot: "seriesHero.status.pilot",
  ended: "seriesHero.status.ended",
  canceled: "seriesHero.status.canceled",
  cancelled: "seriesHero.status.canceled",
};

export function seriesRunStatus(providerStatus: string | null | undefined, ended?: boolean): string | null {
  const key = providerStatus ? STATUS_KEY[providerStatus.trim().toLowerCase()] : undefined;
  if (key) return t(key as never);
  return ended ? t("seriesHero.status.ended") : null;
}

export function seriesHeroLine(facts: { network?: string | null; providerStatus?: string | null } | undefined, ended?: boolean): string | null {
  const parts = [facts?.network?.trim() || null, seriesRunStatus(facts?.providerStatus, ended)].filter(
    (part): part is string => Boolean(part)
  );
  return parts.length > 0 ? parts.join(" · ") : null;
}
