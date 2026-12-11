import { z } from "zod";

export const seriesTypeSchema = z.enum(["standard", "daily", "anime"]);
/**
 * Sonarr v4 monitor options (ledger #269 G4 adds existing, pilot and recent):
 * - existing: regular episodes that have a file;
 * - pilot: episode 1 of the first regular season;
 * - recent: regular episodes aired in the last 90 days, airing later, or with no air date yet.
 * Specials (season 0) are a separate toggle, as Sonarr's Monitor/Unmonitor Specials.
 */
export const storedSeriesMonitorModeSchema = z.enum([
  "all",
  "future",
  "missing",
  "existing",
  "pilot",
  "recent",
  "firstSeason",
  "lastSeason",
  "none",
]);
export type StoredSeriesMonitorMode = z.infer<typeof storedSeriesMonitorModeSchema>;
/** Reapplication can leave regular episodes as they are and only change specials. */
export const reapplySeriesMonitorModeSchema = z.enum([
  ...storedSeriesMonitorModeSchema.options,
  "keep",
]);
/** Specials: keep their flags, or monitor / unmonitor every season-0 episode. */
export const seriesSpecialsMonitoringSchema = z.enum(["keep", "monitor", "unmonitor"]);
/** Sonarr "Recent Episodes": aired within this many days, plus everything later. */
export const RECENT_EPISODE_DAYS = 90;
export const seriesOptionsParamsSchema = z.object({ id: z.string().uuid() }).strict();
export const seriesOptionsSaveSchema = z
  .object({
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    seriesType: seriesTypeSchema,
    // Omission preserves the preference; this never reapplies existing monitor flags.
    storedMonitorMode: storedSeriesMonitorModeSchema.optional(),
    // Sonarr "Season Folder": omission keeps the stored choice.
    seasonFolder: z.boolean().optional(),
  })
  .strict();

/** Stored preference is nullable: omission does not imply the runtime's universal default. */
export interface SeriesOptionsSnapshot {
  domain: "series";
  identityId: string;
  revision: string;
  policyState: "options" | "default" | "legacy" | "invalid";
  seriesType: z.infer<typeof seriesTypeSchema> | null;
  storedMonitorMode: z.infer<typeof storedSeriesMonitorModeSchema> | null;
  /** false = episodes go directly into the series folder; absent on an older server (= true) */
  seasonFolder?: boolean;
  editable: boolean;
}
