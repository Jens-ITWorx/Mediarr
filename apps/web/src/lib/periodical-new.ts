/** OM107 — an issue published within the last seven days counts as new. */
export const NEW_ISSUE_DAYS = 7;

export function isNewIssue(publishedAt: string | null, now: Date = new Date()): boolean {
  if (!publishedAt) return false;
  const at = Date.parse(publishedAt);
  if (!Number.isFinite(at)) return false;
  const age = now.getTime() - at;
  return age >= -86_400_000 && age <= NEW_ISSUE_DAYS * 86_400_000;
}
