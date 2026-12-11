/** VI081: how long a wanted title has been searched for, with a bar that grows towards three months. */
export const WANTED_AGE_FULL_DAYS = 90;

export function wantedAge(firstSearchAt: unknown, now: number): { days: number; fraction: number } | null {
  if (typeof firstSearchAt !== "string") return null;
  const at = Date.parse(firstSearchAt);
  // an unreadable or future timestamp is not shown as an age
  if (!Number.isFinite(at) || at > now + 60_000) return null;
  const days = Math.floor(Math.max(0, now - at) / 86_400_000);
  return { days, fraction: Math.min(1, Math.max(0.04, days / WANTED_AGE_FULL_DAYS)) };
}
