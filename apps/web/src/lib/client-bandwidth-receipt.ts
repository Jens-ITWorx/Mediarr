export interface SavedBandwidthWindow { start: string; end: string; downloadKiBps: number | null; uploadKiBps: number | null; days?: number[] }
const sameDays = (a: unknown, b: number[] | undefined) =>
  b === undefined ? a === undefined : Array.isArray(a) && a.length === b.length && a.every((day, index) => day === b[index]);
/** Current bandwidth endpoint returns the exact parsed schedule submitted; no normalization or reordering. */
export function matchesBandwidthReceipt(value: unknown, submitted: readonly SavedBandwidthWindow[]): value is { schedule: { version: 1; windows: SavedBandwidthWindow[] } } {
  if (!value || typeof value !== "object" || !("schedule" in value) || !value.schedule || typeof value.schedule !== "object") return false;
  const schedule = value.schedule as Record<string, unknown>;
  // ST060: the week grid may store up to 48 windows
  if (schedule.version !== 1 || !Array.isArray(schedule.windows) || schedule.windows.length > 48 || schedule.windows.length !== submitted.length) return false;
  return schedule.windows.every((window: unknown, index: number) => {
    if (!window || typeof window !== "object") return false;
    const row = window as Record<string, unknown>, expected = submitted[index]!;
    return typeof row.start === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(row.start) && typeof row.end === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(row.end) && row.start !== row.end &&
      [row.downloadKiBps, row.uploadKiBps].every(limit => limit === null || typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && limit <= 2_097_151) &&
      row.start === expected.start && row.end === expected.end && row.downloadKiBps === expected.downloadKiBps && row.uploadKiBps === expected.uploadKiBps && sameDays(row.days, expected.days);
  });
}
