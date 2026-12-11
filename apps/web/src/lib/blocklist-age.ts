/**
 * OP091: the "older than a year" cut-off for the blocklist filter. Rounded to the start of the UTC
 * day so the request (and its cache key) stays the same for a whole day.
 */
export function yearAgoCutoff(now: number = Date.now()): string {
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - 365);
  return day.toISOString();
}

/**
 * OP091: lift a batch of old blocks one by one through the normal remove route (each still passes
 * the Observe/admin guard). Stops nothing on a single refusal: returns how many were lifted and the
 * ids the server refused, so the page can say exactly what happened.
 */
export async function liftBlocks(
  ids: readonly string[],
  remove: (id: string) => Promise<unknown>
): Promise<{ lifted: number; refused: string[] }> {
  let lifted = 0;
  const refused: string[] = [];
  for (const id of ids) {
    try {
      await remove(id);
      lifted++;
    } catch {
      refused.push(id);
    }
  }
  return { lifted, refused };
}
