/**
 * FS037 — a file whose playing time differs a lot from the provider's runtime is probably the wrong
 * edition, a sample or a cut version. "A lot" is at least 10 minutes AND at least 10 %, so an
 * extended cut of a few minutes or rounded metadata never raises it.
 */
export interface RuntimeMismatch {
  actualMinutes: number;
  expectedMinutes: number;
}

export function runtimeMismatch(
  durationSeconds: unknown,
  expectedMinutes: number | null | undefined
): RuntimeMismatch | null {
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0)
    return null;
  if (typeof expectedMinutes !== "number" || !Number.isFinite(expectedMinutes) || expectedMinutes <= 0)
    return null;
  const actualMinutes = Math.round(durationSeconds / 60);
  const diff = Math.abs(actualMinutes - expectedMinutes);
  if (diff < 10 || diff < expectedMinutes * 0.1) return null;
  return { actualMinutes, expectedMinutes };
}
