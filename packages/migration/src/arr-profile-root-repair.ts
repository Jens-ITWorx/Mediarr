import type { Db } from "@mediarr/database";
import { normalizeRepresentationSlot, type RepresentationSlot } from "@mediarr/domain";

export const ARR_PROFILE_ROOT_REPAIR_PREFIX = "migration.arr.profile-root.";
export const arrProfileRootRepairKey = (profileId: string) =>
  ARR_PROFILE_ROOT_REPAIR_PREFIX + profileId;

export interface ArrProfileRootRepair {
  sourceKey: string;
  previousRootFolderId: string;
  rootFolderId: string;
}

/** Accept only the recorded root-only correction of the exact deterministic Arr profile. */
export async function matchesRepairedArrProfileRoot(
  db: Db,
  profileId: string,
  sourceKey: string,
  expected: readonly RepresentationSlot[],
  current: readonly RepresentationSlot[]
): Promise<boolean> {
  if (expected.length !== 1 || current.length !== 1 || expected[0]?.key !== "default") return false;
  const row = await db.selectFrom("app_settings").select("value")
    .where("key", "=", arrProfileRootRepairKey(profileId)).executeTakeFirst();
  if (!row) return false;
  const receipt = JSON.parse(row.value) as Partial<ArrProfileRootRepair> | null;
  if (!receipt || receipt.sourceKey !== sourceKey ||
      receipt.previousRootFolderId !== expected[0].rootFolderId ||
      typeof receipt.rootFolderId !== "string" ||
      receipt.rootFolderId === receipt.previousRootFolderId) return false;
  const repaired = normalizeRepresentationSlot({ ...expected[0], rootFolderId: receipt.rootFolderId });
  return JSON.stringify(current) === JSON.stringify([repaired]);
}
