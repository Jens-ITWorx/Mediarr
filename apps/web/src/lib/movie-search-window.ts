import { z } from "zod";
import { addDays, isCalendarDate } from "./calendar.js";
const policySchema = z.object({ daysBeforeDigitalRelease: z.number().int().min(0).max(90), region: z.string().regex(/^[A-Z]{2}$/), revision: z.string().regex(/^[a-f0-9]{64}$/), source: z.literal("global-movie-policy"), scope: z.literal("additional-regional-digital-window") });
const date = z.string().refine(isCalendarDate).nullable();
const windowSchema = z.object({ daysBeforeDigitalRelease: z.number().int().min(1).max(90), region: z.string().regex(/^[A-Z]{2}$/), digitalDate: date, searchFrom: date, source: z.literal("tmdb").nullable(), state: z.enum(["open", "scheduled", "unknown", "not-applicable"]), reason: z.enum(["digital-date", "source-unproven", "date-unavailable", "minimum-availability"]).nullable() });
export type MovieSearchWindow = z.infer<typeof windowSchema>;
export function readMovieSearchWindowPolicy(value: unknown) { const parsed = policySchema.safeParse(value); return parsed.success ? parsed.data : null; }
export function readMovieSearchWindow(value: unknown): MovieSearchWindow | null {
  const parsed = windowSchema.safeParse(value); if (!parsed.success) return null;
  const row = parsed.data;
  if (row.state === "open" || row.state === "scheduled") {
    if (!row.digitalDate || !row.searchFrom || row.source !== "tmdb" || row.reason !== "digital-date" || addDays(row.digitalDate, -row.daysBeforeDigitalRelease) !== row.searchFrom) return null;
  } else if (row.searchFrom !== null) return null;
  return row;
}
export function movieSearchWindowPayload(days: string, region: string, revision: string) {
  if (!/^\d+$/.test(days.trim())) return null;
  const daysBeforeDigitalRelease = Number(days), country = region.trim().toUpperCase();
  if (!Number.isInteger(daysBeforeDigitalRelease) || daysBeforeDigitalRelease < 0 || daysBeforeDigitalRelease > 90 || !/^[A-Z]{2}$/.test(country) || !/^[a-f0-9]{64}$/.test(revision)) return null;
  return { daysBeforeDigitalRelease, region: country, expectedRevision: revision };
}
