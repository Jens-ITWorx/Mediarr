/**
 * ST032: a quality-definition size limit is easier to judge next to a runtime. A limit stored per
 * file (GiB) is shown as the rate it implies for a typical runtime, and a limit stored as a rate
 * (MiB per minute) as the file size it implies. The conversion is display only: the stored unit and
 * value never change, so the decision engine keeps evaluating exactly what was saved.
 */
export type SizeLimitUnit = "GiB" | "MiB/min";

/** Typical runtimes offered as the comparison point, in minutes. */
export const TYPICAL_RUNTIMES = [22, 45, 60, 90, 120, 150, 180] as const;
export const DEFAULT_TYPICAL_RUNTIME = 120;

/** Slider ranges per unit; the number field next to it still accepts any non-negative value. */
export const SIZE_SLIDER_BOUNDS: Readonly<Record<SizeLimitUnit, { max: number; step: number }>> = {
  GiB: { max: 100, step: 0.1 },
  "MiB/min": { max: 1000, step: 1 },
};

/** The other unit's value for the same limit at the given runtime, or null when it cannot be known. */
export function convertSizeLimit(
  value: number | null | undefined,
  unit: SizeLimitUnit,
  runtimeMinutes: number
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  if (!Number.isFinite(runtimeMinutes) || runtimeMinutes <= 0) return null;
  return unit === "GiB" ? (value * 1024) / runtimeMinutes : (value * runtimeMinutes) / 1024;
}

/** The unit the converted value is expressed in. */
export const convertedUnit = (unit: SizeLimitUnit): SizeLimitUnit => (unit === "GiB" ? "MiB/min" : "GiB");

/** One decimal for GiB, whole numbers for MiB/min above 10, so the hint stays short. */
export function roundConverted(value: number, unit: SizeLimitUnit): number {
  if (unit === "GiB") return Math.round(value * 10) / 10;
  return value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
}

/** The slider position for a value; values beyond the slider range pin to its end. */
export function sliderValue(value: number | null | undefined, unit: SizeLimitUnit): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(value, SIZE_SLIDER_BOUNDS[unit].max);
}
