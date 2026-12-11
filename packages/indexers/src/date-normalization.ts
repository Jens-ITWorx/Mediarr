const MONTHS = new Map(
  [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ].flatMap((month, index) => [
    [month, index + 1] as const,
    [month.slice(0, 3), index + 1] as const,
  ])
);

const ISO_CALENDAR_DATE = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})(?=$|[Tt ])/;
const ISO_DATE_TIME =
  /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?$/;
const CLOCK_TIME = /(?:^|[^\d])(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:\s*([AaPp][Mm])\b)?/g;
const RFC_DATE =
  /^(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{2}|\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:\s+([A-Za-z]{1,5}|[+-]\d{2}:?\d{2}))?)?$/i;
const MONTH_FIRST_DATE =
  /^([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{2}|\d{4})(?=$|[\s,])/i;
const NUMERIC_MONTH_FIRST_DATE = /^(\d{1,2})([./-])(\d{1,2})\2(\d{2}|\d{4})(?=$|[\sT])/;
const NUMERIC_YEAR_FIRST_DATE = /^(\d{4})([/.])(\d{1,2})\2(\d{1,2})(?=$|[\sT])/;
const SPACE_SEPARATED_NUMERIC_DATE = /^(\d{1,2})\s+(\d{1,2})\s+(\d{2}|\d{4})(?=$|[\sT])/;
const YEAR_FIRST_MONTH_DATE = /^(\d{4})\s+([A-Za-z]{3,9})\s+(\d{1,2})(?=$|[\sT])/i;
const DASHED_DAY_MONTH_DATE = /^(\d{1,2})-([A-Za-z]{3,9})-(\d{2}|\d{4})(?=$|[\sT])/i;
const SPACE_SEPARATED_YEAR_FIRST_DATE = /^(\d{4})\s+(\d{1,2})\s+(\d{1,2})(?=$|[\sT])/;

/** Normalize feed/definition dates to an ISO instant; timezone-free values are interpreted as UTC. */
export function normalizePublishDate(value: string | null | undefined): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (!hasValidClockTimes(text)) return null;

  let parseText = text;
  const iso = ISO_CALENDAR_DATE.exec(text);
  const isoDateTime = ISO_DATE_TIME.exec(text);
  if (iso) {
    if (!isValidCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return null;
    if (text.length > iso[0].length) {
      if (!isoDateTime) return null;
      const hour = Number(isoDateTime[4]);
      const minute = Number(isoDateTime[5]);
      const second = Number(isoDateTime[6] ?? 0);
      if (hour > 23 || minute > 59 || second > 59) return null;

      const offsetHour = Number(isoDateTime[10] ?? 0);
      const offsetMinute = Number(isoDateTime[11] ?? 0);
      if (offsetHour > 23 || offsetMinute > 59) return null;
      if (!isoDateTime[8] && !isoDateTime[9]) parseText = `${text}Z`;
    }
  }

  const rfc = RFC_DATE.exec(text);
  if (rfc) {
    const day = Number(rfc[1]);
    const month = MONTHS.get(rfc[2]!.toLowerCase());
    const year = parseYear(rfc[3]!);
    if (month == null || !isValidCalendarDate(year, month, day)) return null;

    if (rfc[4] !== undefined) {
      const hour = Number(rfc[4]);
      const minute = Number(rfc[5]);
      const second = Number(rfc[6] ?? 0);
      if (hour > 23 || minute > 59 || second > 59) return null;
    }

    const zone = rfc[7];
    if (zone && /^[+-]\d{2}:?\d{2}$/.test(zone)) {
      const offset = zone.slice(1).replace(":", "");
      const offsetHour = Number(offset.slice(0, 2));
      const offsetMinute = Number(offset.slice(2, 4));
      if (offsetHour > 23 || offsetMinute > 59) return null;
    }
  }

  const monthFirst = MONTH_FIRST_DATE.exec(text);
  if (monthFirst) {
    const month = MONTHS.get(monthFirst[1]!.toLowerCase());
    const day = Number(monthFirst[2]);
    const year = parseYear(monthFirst[3]!);
    if (month == null || !isValidCalendarDate(year, month, day)) return null;
  }

  const numericMonthFirst = NUMERIC_MONTH_FIRST_DATE.exec(text);
  if (numericMonthFirst) {
    const month = Number(numericMonthFirst[1]);
    const day = Number(numericMonthFirst[3]);
    const year = parseYear(numericMonthFirst[4]!);
    if (!isValidCalendarDate(year, month, day)) return null;
  }

  const numericYearFirst = NUMERIC_YEAR_FIRST_DATE.exec(text);
  if (numericYearFirst) {
    const year = Number(numericYearFirst[1]);
    const month = Number(numericYearFirst[3]);
    const day = Number(numericYearFirst[4]);
    if (!isValidCalendarDate(year, month, day)) return null;
  }

  const spaceSeparatedYearFirst = SPACE_SEPARATED_YEAR_FIRST_DATE.exec(text);
  if (spaceSeparatedYearFirst) {
    const year = Number(spaceSeparatedYearFirst[1]);
    const month = Number(spaceSeparatedYearFirst[2]);
    const day = Number(spaceSeparatedYearFirst[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
  }

  const spaceSeparated = SPACE_SEPARATED_NUMERIC_DATE.exec(text);
  if (spaceSeparated && !spaceSeparatedYearFirst) {
    const month = Number(spaceSeparated[1]);
    const day = Number(spaceSeparated[2]);
    const year = parseYear(spaceSeparated[3]!);
    if (!isValidCalendarDate(year, month, day)) return null;
  }

  const yearFirstMonth = YEAR_FIRST_MONTH_DATE.exec(text);
  if (yearFirstMonth) {
    const year = Number(yearFirstMonth[1]);
    const month = MONTHS.get(yearFirstMonth[2]!.toLowerCase());
    const day = Number(yearFirstMonth[3]);
    if (month == null || !isValidCalendarDate(year, month, day)) return null;
  }

  const dashedDayMonth = DASHED_DAY_MONTH_DATE.exec(text);
  if (dashedDayMonth) {
    const day = Number(dashedDayMonth[1]);
    const month = MONTHS.get(dashedDayMonth[2]!.toLowerCase());
    const year = parseYear(dashedDayMonth[3]!);
    if (month == null || !isValidCalendarDate(year, month, day)) return null;
  }

  if (parseText === text && !isIsoDateOnly(text) && !hasExplicitTimezone(text)) {
    parseText = `${text} UTC`;
  }

  const timestamp = Date.parse(parseText);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function isIsoDateOnly(text: string): boolean {
  const match = ISO_CALENDAR_DATE.exec(text);
  return match !== null && match[0].length === text.length;
}

function hasExplicitTimezone(text: string): boolean {
  if (/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(text)) return true;
  const suffix = /\s([A-Za-z]{1,5})$/.exec(text)?.[1]?.toUpperCase();
  return suffix !== undefined && suffix !== "AM" && suffix !== "PM";
}

function hasValidClockTimes(text: string): boolean {
  CLOCK_TIME.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLOCK_TIME.exec(text)) !== null) {
    const hour = Number(match[1]);
    if (hour > 23 || Number(match[2]) > 59 || Number(match[3] ?? 0) > 59) return false;
    if (match[5] && (hour < 1 || hour > 12)) return false;
  }
  return true;
}

function parseYear(value: string): number {
  const year = Number(value);
  return value.length === 2 ? year + (year < 50 ? 2000 : 1900) : year;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1]!;
}
