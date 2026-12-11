/**
 * Zod-free `?profileId=` parsing for the Settings route (audit W2): `settings-navigation` is on the
 * first-paint path, so it must not pull the release-restriction schemas (and zod) into the entry
 * chunk. The UUID shape matches the contracts' `z.uuid()` profile scope id; a parity test pins it.
 */
const UUID =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

export function parseReleaseRestrictionProfileFilter(search: unknown): {
  profileId: string | null;
  invalid: boolean;
} {
  if (!search || typeof search !== "object" || Array.isArray(search)) {
    return { profileId: null, invalid: false };
  }

  const requested = (search as Record<string, unknown>).profileId;
  if (requested === undefined || requested === null || requested === "") {
    return { profileId: null, invalid: false };
  }
  if (typeof requested !== "string") return { profileId: null, invalid: true };

  const canonical = requested.toLowerCase();
  return UUID.test(canonical)
    ? { profileId: canonical, invalid: false }
    : { profileId: null, invalid: true };
}
