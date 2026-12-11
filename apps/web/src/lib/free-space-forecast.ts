/** FE004: the server's forecast fitted on measured free space (storage.sample). */
export type FreeSpaceForecast =
  | { state: "insufficient"; samples: number; spanDays: number; needed: number }
  | { state: "stable"; samples: number; spanDays: number; bytesPerDay: number }
  | { state: "filling"; samples: number; spanDays: number; bytesPerDay: number; daysUntilFull: number; fullAt: string };

export type ForecastTone = "neutral" | "success" | "warning" | "danger";

export interface ForecastLine {
  kind: "insufficient" | "stable" | "filling" | "unavailable";
  tone: ForecastTone;
  daysUntilFull: number | null;
  fullAt: string | null;
  bytesPerDay: number | null;
  samples: number;
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * Pure: validate the optional `freeSpaceForecast` of a budget pool. undefined = older server
 * (field absent); null = not applicable (pooled/unknown capacity) or malformed evidence.
 */
export function parseFreeSpaceForecast(value: unknown): FreeSpaceForecast | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const f = value as Record<string, unknown>;
  if (!count(f.samples) || !amount(f.spanDays)) return null;
  if (f.state === "insufficient" && count(f.needed))
    return { state: "insufficient", samples: f.samples, spanDays: f.spanDays, needed: f.needed };
  if (f.state === "stable" && amount(f.bytesPerDay))
    return { state: "stable", samples: f.samples, spanDays: f.spanDays, bytesPerDay: f.bytesPerDay };
  if (
    f.state === "filling" &&
    amount(f.bytesPerDay) &&
    count(f.daysUntilFull) &&
    typeof f.fullAt === "string" &&
    Number.isFinite(Date.parse(f.fullAt))
  )
    return {
      state: "filling",
      samples: f.samples,
      spanDays: f.spanDays,
      bytesPerDay: f.bytesPerDay,
      daysUntilFull: f.daysUntilFull,
      fullAt: f.fullAt,
    };
  return null;
}

/** Within this many days the forecast is a danger; within WATCH_DAYS a warning. */
export const DANGER_DAYS = 14;
export const WATCH_DAYS = 60;

/** Pure: how to present one pool's forecast (missing on older servers or pooled capacity). */
export function forecastLine(forecast: FreeSpaceForecast | null | undefined): ForecastLine {
  if (!forecast)
    return { kind: "unavailable", tone: "neutral", daysUntilFull: null, fullAt: null, bytesPerDay: null, samples: 0 };
  if (forecast.state === "insufficient")
    return { kind: "insufficient", tone: "neutral", daysUntilFull: null, fullAt: null, bytesPerDay: null, samples: forecast.samples };
  if (forecast.state === "stable")
    return { kind: "stable", tone: "success", daysUntilFull: null, fullAt: null, bytesPerDay: forecast.bytesPerDay, samples: forecast.samples };
  return {
    kind: "filling",
    tone: forecast.daysUntilFull <= DANGER_DAYS ? "danger" : forecast.daysUntilFull <= WATCH_DAYS ? "warning" : "neutral",
    daysUntilFull: forecast.daysUntilFull,
    fullAt: forecast.fullAt,
    bytesPerDay: forecast.bytesPerDay,
    samples: forecast.samples,
  };
}
