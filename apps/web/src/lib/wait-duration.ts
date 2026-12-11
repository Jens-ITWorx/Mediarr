import { t } from "../i18n/messages.js";

/**
 * ST042: a wait typed as "90", "90m", "2u", "2h", "1u30m" or "1,5 uur" becomes whole minutes.
 * A bare number stays minutes, as before. Null when the text is not a duration.
 */
const UNIT_MINUTES: Record<string, number> = {
  m: 1,
  min: 1,
  mins: 1,
  minuut: 1,
  minuten: 1,
  minute: 1,
  minutes: 1,
  u: 60,
  h: 60,
  uur: 60,
  hr: 60,
  hrs: 60,
  hour: 60,
  hours: 60,
  d: 1440,
  dag: 1440,
  dagen: 1440,
  day: 1440,
  days: 1440,
};

export function parseWaitMinutes(raw: string): number | null {
  const text = raw.trim().toLowerCase().replace(/,/g, ".");
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)];
  if (parts.length === 0) return null;
  // everything in the text must be one of the number+unit parts (spaces allowed between them)
  if (text.replace(/(\d+(?:\.\d+)?)\s*([a-z]+)/g, "").trim() !== "") return null;
  let minutes = 0;
  for (const [, amount, unit] of parts) {
    const size = UNIT_MINUTES[unit!];
    if (size == null) return null;
    minutes += Number(amount) * size;
  }
  return Number.isFinite(minutes) ? Math.round(minutes) : null;
}

/** "= 2 u 30 min" beside the field, so a typed "150" reads back as hours. */
export function waitPreview(raw: string): string | null {
  const minutes = parseWaitMinutes(raw);
  if (minutes == null) return null;
  if (minutes === 0) return t("waitDuration.none");
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const parts = [
    days ? t("waitDuration.days", { count: days }) : null,
    hours ? t("waitDuration.hours", { count: hours }) : null,
    rest ? t("waitDuration.minutes", { count: rest }) : null,
  ].filter(Boolean);
  return `= ${parts.join(" ")}`;
}
