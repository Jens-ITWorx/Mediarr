import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { z } from "zod";

/**
 * ST017: who a quality profile could be assigned to in bulk. A movie or series reaches a quality
 * profile through its setup (representation profile) slots, so the candidates are the setups of
 * the domain that use this profile, plus the titles matching the operator's filters. Read only;
 * the assignment itself runs through the existing previewed, CAS-guarded /library/mass-edit.
 */
export const BULK_ASSIGN_TITLE_LIMIT = 2000;

export const bulkAssignQuery = z.strictObject({
  domain: z.enum(["movie", "series"]),
  /** "any", "none" (inherits the default) or a setup id */
  currentSetup: z.string().min(1).max(64).default("any"),
  tagId: z.coerce.number().int().positive().optional(),
  yearFrom: z.coerce.number().int().min(1800).max(3000).optional(),
  yearTo: z.coerce.number().int().min(1800).max(3000).optional(),
});
export type BulkAssignQuery = z.infer<typeof bulkAssignQuery>;

export interface BulkAssignCandidates {
  setups: { id: string; name: string; updatedAt: string }[];
  /** every setup of the domain, for the "current setup" filter */
  allSetups: { id: string; name: string }[];
  titles: { id: string; title: string; year: number | null; currentSetupId: string | null }[];
  total: number;
  truncated: boolean;
}

/** True when a stored slot list routes any slot to this quality profile. */
export function setupUsesProfile(slotsJson: string, qualityProfileId: string): boolean {
  try {
    const slots = JSON.parse(slotsJson) as unknown;
    return (
      Array.isArray(slots) &&
      slots.some(
        (slot) => !!slot && typeof slot === "object" && (slot as { qualityProfileId?: unknown }).qualityProfileId === qualityProfileId
      )
    );
  } catch {
    return false;
  }
}

export async function readBulkAssignCandidates(
  db: Db,
  qualityProfileId: string,
  query: BulkAssignQuery
): Promise<BulkAssignCandidates> {
  const setups = await db
    .selectFrom("representation_profiles")
    .select(["id", "name", "slots", "updated_at"])
    .where("domain", "=", query.domain)
    .orderBy("name")
    .execute();
  const table = query.domain === "movie" ? "movies" : "series";
  let titles = db
    .selectFrom(`${table} as t` as "movies as t")
    .select(["t.identity_id as id", "t.title as title", "t.year as year", "t.representation_profile_id as currentSetupId"]);
  if (query.currentSetup === "none") titles = titles.where("t.representation_profile_id", "is", null);
  else if (query.currentSetup !== "any") titles = titles.where("t.representation_profile_id", "=", query.currentSetup);
  if (query.yearFrom !== undefined) titles = titles.where("t.year", ">=", query.yearFrom);
  if (query.yearTo !== undefined) titles = titles.where("t.year", "<=", query.yearTo);
  if (query.tagId !== undefined) {
    const prefix = `${query.domain}:`;
    titles = titles.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("resource_tags as rt")
          .select("rt.tag_id")
          .where("rt.tag_id", "=", query.tagId!)
          .where(sql<boolean>`rt.resource_ref = (${prefix} || t.identity_id)`)
      )
    );
  }
  const rows = await titles.orderBy("t.sort_title").orderBy("t.identity_id").limit(BULK_ASSIGN_TITLE_LIMIT + 1).execute();
  return {
    setups: setups
      .filter((setup) => setupUsesProfile(setup.slots, qualityProfileId))
      .map((setup) => ({ id: setup.id, name: setup.name, updatedAt: setup.updated_at })),
    allSetups: setups.map((setup) => ({ id: setup.id, name: setup.name })),
    titles: rows.slice(0, BULK_ASSIGN_TITLE_LIMIT),
    total: Math.min(rows.length, BULK_ASSIGN_TITLE_LIMIT),
    truncated: rows.length > BULK_ASSIGN_TITLE_LIMIT,
  };
}
