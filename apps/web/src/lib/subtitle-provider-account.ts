/**
 * The account part of a subtitle provider save (audit 2026-12-24, finding 2). The account is
 * write-only: it is sent when typed, `null` removes it, and an untouched form keeps the stored one.
 * A username without a password keeps the stored password only when the username is unchanged;
 * the server checks that.
 */
export function providerAccountPatch(
  username: string,
  password: string,
  clear: boolean
): { account?: { username: string; password?: string } | null } {
  if (clear) return { account: null };
  const name = username.trim();
  if (!name) return {};
  return { account: { username: name, ...(password ? { password } : {}) } };
}
