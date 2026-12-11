import { t } from "../i18n/messages.js";
import { compactDuration } from "./activity-row-hints.js";

/**
 * OP007 — how long each step of an activity's transition timeline lasted. A step lasts from its own
 * time until the next step in time; the last step of finished work has no end (it IS the end), and
 * the last step of running work lasts until now. The longest step with a real duration is marked so
 * the operator sees at once where the time went (search, download or import).
 */
export interface PhaseDuration {
  /** milliseconds this step lasted; null when it cannot be known */
  ms: number | null;
  /** "4 min", "<1 min" — null when the duration is unknown */
  text: string | null;
  /** true for the single longest step (only when at least two steps have a duration) */
  longest: boolean;
}

export function phaseDurations(
  transitions: readonly { occurredAt: string }[],
  options: { running: boolean; now: number }
): PhaseDuration[] {
  const times = transitions.map((transition) => Date.parse(transition.occurredAt));
  const order = times
    .map((time, index) => ({ time, index }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((a, b) => a.time - b.time || a.index - b.index);
  const result: PhaseDuration[] = transitions.map(() => ({ ms: null, text: null, longest: false }));
  order.forEach((entry, position) => {
    const next = order[position + 1];
    const end = next ? next.time : options.running ? options.now : null;
    if (end == null || end < entry.time) return;
    const ms = end - entry.time;
    result[entry.index] = { ms, text: durationText(ms), longest: false };
  });
  const measured = result.filter((entry) => entry.ms != null);
  if (measured.length >= 2) {
    let longestIndex = -1;
    result.forEach((entry, index) => {
      if (entry.ms != null && entry.ms > 0 && (longestIndex < 0 || entry.ms > result[longestIndex]!.ms!)) longestIndex = index;
    });
    if (longestIndex >= 0) result[longestIndex] = { ...result[longestIndex]!, longest: true };
  }
  return result;
}

function durationText(ms: number): string {
  return ms < 60_000 ? t("activityPhase.underMinute") : compactDuration(ms);
}
