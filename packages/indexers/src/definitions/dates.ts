import { normalizePublishDate } from "../date-normalization.js";

/**
 * Date filters for definitions (clean-room, ADR 0002): `dateparse` with a Go reference layout
 * ("2006-01-02") or a .NET custom format ("yyyy-MM-dd HH:mm zzz", what current definitions use),
 * `timeago` for relative phrases ("3 hours ago") and `fuzzytime` for either. Each returns an ISO
 * instant or "" when the value cannot be read, so a bad date stays unknown instead of guessed.
 */

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

type Part = "year4" | "year2" | "month" | "monthName" | "day" | "hour24" | "hour12" | "minute" | "second" | "fraction" | "fractionDigits" | "ampm" | "zone" | "weekday" | "zoneName";

// Longest tokens first so "2006" wins over "2" and "January" over "Jan".
const LAYOUT_TOKENS: { token: string; part: Part; pattern: string }[] = [
  { token: "January", part: "monthName", pattern: "([A-Za-z]{3,9})" },
  { token: "Monday", part: "weekday", pattern: "[A-Za-z]{3,9}" },
  { token: "Z07:00", part: "zone", pattern: "(Z|[+-]\\d{2}:\\d{2})" },
  { token: "-07:00", part: "zone", pattern: "([+-]\\d{2}:\\d{2})" },
  { token: "Z0700", part: "zone", pattern: "(Z|[+-]\\d{4})" },
  { token: "-0700", part: "zone", pattern: "([+-]\\d{4})" },
  { token: "2006", part: "year4", pattern: "(\\d{4})" },
  { token: ".000", part: "fraction", pattern: "(\\.\\d+)" },
  { token: ".999", part: "fraction", pattern: "(\\.\\d+)?" },
  { token: "Jan", part: "monthName", pattern: "([A-Za-z]{3})" },
  { token: "Mon", part: "weekday", pattern: "[A-Za-z]{3}" },
  { token: "MST", part: "zoneName", pattern: "([A-Z]{2,5})" },
  { token: "-07", part: "zone", pattern: "([+-]\\d{2})" },
  { token: "01", part: "month", pattern: "(\\d{2})" },
  { token: "02", part: "day", pattern: "(\\d{2})" },
  { token: "_2", part: "day", pattern: "\\s?(\\d{1,2})" },
  { token: "03", part: "hour12", pattern: "(\\d{2})" },
  { token: "04", part: "minute", pattern: "(\\d{2})" },
  { token: "05", part: "second", pattern: "(\\d{2})" },
  { token: "06", part: "year2", pattern: "(\\d{2})" },
  { token: "15", part: "hour24", pattern: "(\\d{1,2})" },
  { token: "PM", part: "ampm", pattern: "([AaPp][Mm])" },
  { token: "pm", part: "ampm", pattern: "([AaPp][Mm])" },
  { token: "1", part: "month", pattern: "(\\d{1,2})" },
  { token: "2", part: "day", pattern: "(\\d{1,2})" },
  { token: "3", part: "hour12", pattern: "(\\d{1,2})" },
  { token: "4", part: "minute", pattern: "(\\d{1,2})" },
  { token: "5", part: "second", pattern: "(\\d{1,2})" },
];

/** .NET custom date format specifiers; a run of one letter is one specifier. */
const NET_TOKENS: Record<string, { part: Part; pattern: string }> = {
  yyyy: { part: "year4", pattern: "(\\d{4})" },
  yy: { part: "year2", pattern: "(\\d{2})" },
  MMMM: { part: "monthName", pattern: "([A-Za-z]{3,9})" },
  MMM: { part: "monthName", pattern: "([A-Za-z]{3,4})" },
  MM: { part: "month", pattern: "(\\d{2})" },
  M: { part: "month", pattern: "(\\d{1,2})" },
  dddd: { part: "weekday", pattern: "[A-Za-z]{3,9}" },
  ddd: { part: "weekday", pattern: "[A-Za-z]{3}" },
  dd: { part: "day", pattern: "(\\d{2})" },
  d: { part: "day", pattern: "(\\d{1,2})" },
  HH: { part: "hour24", pattern: "(\\d{2})" },
  H: { part: "hour24", pattern: "(\\d{1,2})" },
  hh: { part: "hour12", pattern: "(\\d{2})" },
  h: { part: "hour12", pattern: "(\\d{1,2})" },
  mm: { part: "minute", pattern: "(\\d{2})" },
  m: { part: "minute", pattern: "(\\d{1,2})" },
  ss: { part: "second", pattern: "(\\d{2})" },
  s: { part: "second", pattern: "(\\d{1,2})" },
  tt: { part: "ampm", pattern: "([AaPp][Mm])" },
  zzz: { part: "zone", pattern: "(Z|[+-]\\d{2}:?\\d{2})" },
  zz: { part: "zone", pattern: "([+-]\\d{2})" },
  K: { part: "zone", pattern: "(Z|[+-]\\d{2}:\\d{2})?" },
};

/** Go layouts are written with the reference date's own digits and names; .NET formats never are. */
function isNetFormat(layout: string): boolean {
  return !/\d|Jan|Mon|MST|PM/.test(layout) && /[yMdHhmst]/.test(layout);
}

function netToken(layout: string, at: number): { length: number; part: Part; pattern: string } | null {
  const letter = layout[at]!;
  let length = 1;
  while (layout[at + length] === letter) length++;
  if (letter === "f") return { length, part: "fractionDigits", pattern: `(\\d{${Math.min(length, 7)}})` };
  const hit = NET_TOKENS[letter.repeat(length)];
  return hit ? { length, ...hit } : null;
}

const layoutCache = new Map<string, { regex: RegExp; parts: Part[] }>();

function compileLayout(layout: string): { regex: RegExp; parts: Part[] } {
  const cached = layoutCache.get(layout);
  if (cached) return cached;
  const net = isNetFormat(layout);
  let source = "";
  const parts: Part[] = [];
  let i = 0;
  while (i < layout.length) {
    const go = net ? undefined : LAYOUT_TOKENS.find((candidate) => layout.startsWith(candidate.token, i));
    const hit = net ? netToken(layout, i) : go ? { length: go.token.length, part: go.part, pattern: go.pattern } : null;
    if (hit) {
      source += hit.pattern;
      if (hit.part !== "weekday") parts.push(hit.part);
      i += hit.length;
    } else {
      const ch = layout[i]!;
      source += /\s/.test(ch) ? "\\s+" : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  const compiled = { regex: new RegExp(`^\\s*${source}\\s*$`, "i"), parts };
  if (layoutCache.size > 128) layoutCache.clear();
  layoutCache.set(layout, compiled);
  return compiled;
}

/**
 * Parses `value` with a Go reference layout ("2006-01-02 15:04", "Jan 2, 2006") or a .NET custom
 * format ("yyyy-MM-dd HH:mm", "MMM d, yyyy"). A layout without a year means the most recent such
 * date (sites leave the year off for this year's uploads); one without a date means today.
 */
export function parseLayout(value: string, layout: string, now = Date.now()): string | null {
  if (value.length > 200 || layout.length > 100) return null;
  const { regex, parts } = compileLayout(layout);
  const match = regex.exec(value);
  if (!match) return null;
  const has = (...wanted: Part[]) => parts.some((part) => wanted.includes(part));
  const hasYear = has("year4", "year2");
  const hasDate = hasYear || has("month", "monthName", "day");
  const today = new Date(now);
  let year = today.getUTCFullYear();
  let month = hasDate ? 1 : today.getUTCMonth() + 1;
  let day = hasDate ? 1 : today.getUTCDate();
  let hour = 0;
  let minute = 0;
  let second = 0;
  let ms = 0;
  let pm: boolean | null = null;
  let offsetMinutes = 0;
  parts.forEach((part, index) => {
    const raw = match[index + 1];
    if (raw === undefined) return;
    switch (part) {
      case "year4": year = Number(raw); break;
      case "year2": year = 2000 + Number(raw); break;
      case "month": month = Number(raw); break;
      case "monthName": {
        const found = MONTHS.findIndex((name) => name.startsWith(raw.toLowerCase().slice(0, 3)));
        month = found === -1 ? NaN : found + 1;
        break;
      }
      case "day": day = Number(raw); break;
      case "hour24": hour = Number(raw); break;
      case "hour12": hour = Number(raw); break;
      case "minute": minute = Number(raw); break;
      case "second": second = Number(raw); break;
      case "fraction": ms = Math.round(Number(`0${raw}`) * 1000); break;
      case "fractionDigits": ms = Math.round(Number(`0.${raw}`) * 1000); break;
      case "ampm": pm = raw.toLowerCase() === "pm"; break;
      case "zone": {
        if (raw.toUpperCase() === "Z") break;
        const zone = /^([+-])(\d{2}):?(\d{2})?$/.exec(raw);
        if (zone) offsetMinutes = (zone[1] === "-" ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3] ?? 0));
        break;
      }
      case "zoneName": break;
      case "weekday": break;
    }
  });
  if (pm !== null) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (pm ? 12 : 0);
  }
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 && second <= 60)) return null;
  const at = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(at);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  const instant = new Date(at - offsetMinutes * 60_000);
  // a day of slack: a site ahead of UTC may already show tomorrow's date
  if (!hasYear && instant.getTime() > now + 86_400_000) instant.setUTCFullYear(instant.getUTCFullYear() - 1);
  return instant.toISOString();
}

const UNIT_MS: Record<string, number> = {
  s: 1000, sec: 1000, secs: 1000, second: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000,
  d: 86_400_000, day: 86_400_000,
  w: 604_800_000, wk: 604_800_000, week: 604_800_000,
  mo: 2_592_000_000, mon: 2_592_000_000, month: 2_592_000_000,
  y: 31_536_000_000, yr: 31_536_000_000, year: 31_536_000_000,
};

/** "3 hours ago", "1 day 2 hours", "an hour ago", "just now", "yesterday" → ISO instant. */
export function parseTimeAgo(value: string, now = Date.now()): string | null {
  const text = value.trim().toLowerCase();
  if (!text || text.length > 200) return null;
  if (/^(just\s+)?now$/.test(text) || text === "today") return new Date(now).toISOString();
  if (text === "yesterday") return new Date(now - 86_400_000).toISOString();
  const pairs = text.replace(/\bago\b/, "").replace(/,|\band\b/g, " ");
  const pattern = /(\d+(?:\.\d+)?|an?|one)\s*([a-z]+)/g;
  let total = 0;
  let found = false;
  let consumed = "";
  for (const match of pairs.matchAll(pattern)) {
    const amount = match[1] === "a" || match[1] === "an" || match[1] === "one" ? 1 : Number(match[1]);
    const unit = match[2]!.replace(/s$/, "");
    const ms = UNIT_MS[unit];
    if (ms === undefined || !Number.isFinite(amount)) return null;
    total += amount * ms;
    found = true;
    consumed += match[0];
  }
  if (!found || consumed.replace(/\s/g, "").length !== pairs.replace(/\s/g, "").length) return null;
  return new Date(now - total).toISOString();
}

/** "today 14:05", "yesterday, 09:00", relative phrases, or any absolute date we can read. */
export function parseFuzzyTime(value: string, now = Date.now()): string | null {
  const text = value.trim();
  const relative = parseTimeAgo(text, now);
  if (relative) return relative;
  const dayWord = /^(today|yesterday)(?:\s*,?\s*(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/i.exec(text);
  if (dayWord) {
    const base = new Date(now - (dayWord[1]!.toLowerCase() === "yesterday" ? 86_400_000 : 0));
    let hour = Number(dayWord[2] ?? 0);
    if (dayWord[5]) hour = (hour % 12) + (dayWord[5].toLowerCase() === "pm" ? 12 : 0);
    const at = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, Number(dayWord[3] ?? 0), Number(dayWord[4] ?? 0));
    return Number.isFinite(at) && hour <= 23 ? new Date(at).toISOString() : null;
  }
  return normalizePublishDate(text);
}
