import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { hideAdultRef } from "./adultScope.js";

/**
 * OP036: more than one LIVE grab for the same item and representation slot means the same thing is
 * being downloaded twice (bandwidth, ratio, an import race). Read-only: it signals, never cancels.
 */
export const LIVE_GRAB_STATES = ["pending", "dispatching", "dispatch_unknown", "sent", "downloading", "completed"] as const;

export interface DuplicateGrab {
  id: string;
  releaseTitle: string;
  status: string;
  grabbedAt: string;
  downloadClientId: string | null;
  indexerId: string | null;
}
export interface DuplicateGrabGroup {
  resourceRef: string;
  slotKey: string | null;
  grabs: DuplicateGrab[];
}
export interface DuplicateGrabSummary {
  groups: DuplicateGrabGroup[];
  truncated: boolean;
}

const MAX_GROUPS = 50;

export async function duplicateGrabs(db: Db, options: { hidePrivate: boolean }): Promise<DuplicateGrabSummary> {
  const slot = sql<string>`coalesce(grabs.representation_slot_key, grabs.representation_slot, '')`;
  let keys = db
    .selectFrom("grabs")
    .select(["grabs.resource_ref as resource_ref", slot.as("slot")])
    .where("grabs.resource_ref", "is not", null)
    .where("grabs.status", "in", [...LIVE_GRAB_STATES])
    .groupBy(["grabs.resource_ref", slot])
    .having(sql<number>`count(*)`, ">", 1)
    .orderBy("grabs.resource_ref")
    .limit(MAX_GROUPS + 1);
  if (options.hidePrivate) keys = keys.where(hideAdultRef("grabs.resource_ref"));
  const found = await keys.execute();
  const groups: DuplicateGrabGroup[] = [];
  for (const key of found.slice(0, MAX_GROUPS)) {
    const rows = await db
      .selectFrom("grabs")
      .select(["id", "release_title", "status", "grabbed_at", "download_client_id", "indexer_id"])
      .where("resource_ref", "=", key.resource_ref!)
      .where(sql<string>`coalesce(representation_slot_key, representation_slot, '')`, "=", key.slot)
      .where("status", "in", [...LIVE_GRAB_STATES])
      .orderBy("grabbed_at")
      .limit(20)
      .execute();
    groups.push({
      resourceRef: key.resource_ref!,
      slotKey: key.slot === "" ? null : key.slot,
      grabs: rows.map((row) => ({
        id: row.id,
        releaseTitle: row.release_title,
        status: row.status,
        grabbedAt: row.grabbed_at,
        downloadClientId: row.download_client_id,
        indexerId: row.indexer_id,
      })),
    });
  }
  return { groups, truncated: found.length > MAX_GROUPS };
}
