/**
 * SN092: whether notification quiet hours are on right now, for the top bar. Mirrors the router's
 * rule (`HH:MM-HH:MM`, optional `@1,…` ISO weekdays, a window may cross midnight) on this device's
 * clock. "Partly" when only some enabled rules are quiet; critical messages pass only when every
 * quiet rule lets them.
 */
const WINDOW = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})(?:@([1-7](?:,[1-7]){0,6}))?$/;

export function inQuietWindow(window: string, at: Date): boolean {
  const m = WINDOW.exec(window.trim());
  if (!m) return false;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const now = at.getHours() * 60 + at.getMinutes();
  const days = m[5] ? new Set(m[5].split(",").map(Number)) : null;
  const today = ((at.getDay() + 6) % 7) + 1;
  const yesterday = ((today + 5) % 7) + 1;
  const on = (day: number) => !days || days.has(day);
  if (start === end) return false;
  if (start < end) return now >= start && now < end && on(today);
  if (now >= start) return on(today);
  return now < end && on(yesterday);
}

/** Minutes from `at` until the window's end time of day (always ahead, within a day). */
function minutesToEnd(window: string, at: Date): number {
  const m = WINDOW.exec(window.trim())!;
  const end = Number(m[3]) * 60 + Number(m[4]);
  const now = at.getHours() * 60 + at.getMinutes();
  return (end - now + 24 * 60) % (24 * 60) || 24 * 60;
}

export interface QuietNow {
  /** "07:00": when the last active quiet window ends */
  until: string;
  /** only some enabled rules are quiet */
  partial: boolean;
  /** every quiet rule still lets critical messages through */
  criticalPasses: boolean;
}

export function quietNow(
  quiet: { rules: number; windows: readonly { window: string; bypassCritical: boolean }[] } | null | undefined,
  at: Date
): QuietNow | null {
  if (!quiet) return null;
  const active = quiet.windows.filter((entry) => inQuietWindow(entry.window, at));
  if (active.length === 0) return null;
  const last = active.reduce((best, entry) => (minutesToEnd(entry.window, at) > minutesToEnd(best.window, at) ? entry : best));
  const m = WINDOW.exec(last.window.trim())!;
  return {
    until: `${m[3]}:${m[4]}`,
    partial: active.length < quiet.rules,
    criticalPasses: active.every((entry) => entry.bypassCritical),
  };
}
