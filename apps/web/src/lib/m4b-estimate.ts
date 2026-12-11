/**
 * OM046 — the expected size of a single M4B before it is made: audio at the chosen constant bitrate
 * plus a small container allowance. An estimate for the review step, never a guarantee.
 */
const CONTAINER_OVERHEAD = 1.02;

/** Bitrate strings as the generation form offers them ("128k"); null when not understood. */
export function bitrateBitsPerSecond(bitrate: string): number | null {
  const match = /^(\d{2,3})k$/.exec(bitrate.trim());
  return match ? Number(match[1]) * 1000 : null;
}

export function estimateM4bBytes(durationSeconds: number | null | undefined, bitrate: string): number | null {
  const bits = bitrateBitsPerSecond(bitrate);
  if (!bits || !durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  return Math.round(((durationSeconds * bits) / 8) * CONTAINER_OVERHEAD);
}
