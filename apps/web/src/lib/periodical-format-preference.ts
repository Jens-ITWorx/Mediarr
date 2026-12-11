/** OM110: a publication's format preference — an ordered list, first is most preferred. */
export const PERIODICAL_FORMAT_OPTIONS = ["pdf", "epub", "cbz"] as const;
export type PeriodicalFormatOption = (typeof PERIODICAL_FORMAT_OPTIONS)[number];

export function readFormatPreference(formats: readonly string[]): PeriodicalFormatOption[] {
  return [...new Set(formats.filter((format): format is PeriodicalFormatOption => (PERIODICAL_FORMAT_OPTIONS as readonly string[]).includes(format)))];
}

/** Moves one format up (-1) or down (+1); out-of-range moves leave the list unchanged. */
export function moveFormat(list: readonly PeriodicalFormatOption[], index: number, direction: -1 | 1): PeriodicalFormatOption[] {
  const target = index + direction;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) return [...list];
  const next = [...list];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** Adds a format at the end or removes it; the last accepted format cannot be removed. */
export function toggleFormat(list: readonly PeriodicalFormatOption[], format: PeriodicalFormatOption, on: boolean): PeriodicalFormatOption[] {
  if (on) return list.includes(format) ? [...list] : [...list, format];
  return list.length <= 1 ? [...list] : list.filter((item) => item !== format);
}

export function samePreference(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((format, index) => format === b[index]);
}
