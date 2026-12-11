/**
 * MA051: the library header names how many titles there are before the first page has arrived. The
 * whole-library total of the last visit is kept per library on this device and shown, marked as the
 * last known count, until the server's own total replaces it. No extra request on page load.
 */
export function lastTotalKey(storageKey: string): string {
  return `${storageKey}.lastTotal`;
}

export function readLastTotal(storage: Pick<Storage, "getItem"> | undefined, storageKey: string): number | null {
  try {
    const raw = storage?.getItem(lastTotalKey(storageKey));
    if (raw === null || raw === undefined || raw === "") return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

export function writeLastTotal(storage: Pick<Storage, "setItem"> | undefined, storageKey: string, total: number): void {
  if (!Number.isSafeInteger(total) || total < 0) return;
  try {
    storage?.setItem(lastTotalKey(storageKey), String(total));
  } catch {
    /* nothing remembered for next time */
  }
}

/** Which count the header shows: the live total, the last known one while loading, or none. */
export function headerTotal(
  live: number | undefined,
  lastKnown: number | null,
  loading: boolean
): { kind: "live"; total: number } | { kind: "lastKnown"; total: number } | null {
  if (live !== undefined) return { kind: "live", total: live };
  if (loading && lastKnown !== null) return { kind: "lastKnown", total: lastKnown };
  return null;
}
