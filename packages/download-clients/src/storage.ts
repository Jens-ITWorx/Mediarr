/** Strict upstream byte parsers: never coerce null, booleans, signed or overflowing values. */
export function storageBytes(value: unknown): number | null {
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function storageHiLo(high: unknown, low: unknown): number | null {
  if (typeof high !== "number" || typeof low !== "number" || !Number.isInteger(high) || !Number.isInteger(low) ||
      high < 0 || high > 0xffffffff || low < 0 || low > 0xffffffff) return null;
  const bytes = high * 2 ** 32 + low;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** SABnzbd queue header uses binary GiB, formatted to two decimals.
 * https://github.com/sabnzbd/sabnzbd/blob/develop/sabnzbd/api.py (build_header)
 * https://github.com/sabnzbd/sabnzbd/blob/develop/sabnzbd/filesystem.py (diskspace_all)
 */
export function storageGiB(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) return null;
  const bytes = Math.floor(Number(value) * 1024 ** 3);
  return Number.isSafeInteger(bytes) ? bytes : null;
}
