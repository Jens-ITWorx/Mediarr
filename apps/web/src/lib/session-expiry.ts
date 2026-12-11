/** MA100: warn this long before the session runs out. */
export const SESSION_WARNING_MS = 24 * 60 * 60 * 1000;

/** True when the session ends within the warning window (an unreadable or past time is not warned). */
export function sessionExpiresSoon(expiresAt: string | null | undefined, now: number): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at) || at <= now) return false;
  return at - now <= SESSION_WARNING_MS;
}
