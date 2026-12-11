import { z } from "zod";

/**
 * Audit W11 — in-flight marker on detail responses (artist, game, podcast show, collection). The
 * web polls a detail page fast only while `active` is true and slowly (60 s) otherwise.
 * `jobs` counts running or due-now queued jobs for the item's refs; `downloads` counts grabs the
 * download client is still moving or that await import. Both are read-only counts.
 */
export const detailActivitySchema = z.object({
  active: z.boolean(),
  jobs: z.number().int().nonnegative(),
  downloads: z.number().int().nonnegative(),
});
export type DetailActivity = z.infer<typeof detailActivitySchema>;
