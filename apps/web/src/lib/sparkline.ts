/**
 * VI011: an SVG polyline for a small series of numbers. Gaps (null) break the line instead of
 * pretending a value; fewer than two known points draw nothing, so a fresh client shows no line.
 */
export function sparklinePath(values: readonly (number | null)[], width: number, height: number): string | null {
  const known = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (known.length < 2 || values.length < 2) return null;
  const max = Math.max(...known);
  const step = width / (values.length - 1);
  const y = (value: number) => (max <= 0 ? height - 1 : height - 1 - (value / max) * (height - 2));
  let path = "";
  let pen = false;
  values.forEach((value, index) => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      pen = false;
      return;
    }
    path += `${pen ? "L" : "M"}${(index * step).toFixed(1)} ${y(value).toFixed(1)} `;
    pen = true;
  });
  return path.trim() || null;
}

/** The latest known value of a series, for the text beside the line. */
export function latestValue(values: readonly (number | null)[]): number | null {
  for (let index = values.length - 1; index >= 0; index--) {
    const value = values[index];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

/** "Stalled" when the client reported speeds but the last three were zero while earlier ones were not. */
export function throughputTrend(values: readonly (number | null)[]): "stalled" | "moving" | "idle" | "unknown" {
  const known = values.filter((value): value is number => typeof value === "number");
  if (known.length === 0) return "unknown";
  if (known.every((value) => value === 0)) return "idle";
  const tail = known.slice(-3);
  if (tail.length === 3 && tail.every((value) => value === 0)) return "stalled";
  return "moving";
}
