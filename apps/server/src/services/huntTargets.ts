import { collectHuntTargets } from "./huntDomainScanners.js";
import type { CampaignsTable, Db } from "@mediarr/database";
import type { DecisionPolicy, HuntTarget, HuntTargetPage } from "@mediarr/release-engine";

/**
 * Movie/episode/comic candidates one Hunt page inspects before it returns `complete: false` with
 * an advanced cursor, so a large library with nothing eligible never turns one tick into a
 * whole-library scan. The Change Planner scans without this bound.
 */
export const HUNT_MAX_SCAN = 2_000;

/**
 * Change Planner: every Movie/episode representation slot that a cutoff Hunt would search,
 * under the current policies or with one profile's draft policy. Bounded; `complete` is false when
 * the library exceeds `maxTargets`, so callers report an estimate rather than a false total.
 */
export async function collectUpgradeTargets(
  db: Db,
  profileId: string,
  policyOverride: DecisionPolicy | undefined,
  maxTargets = 20_000
): Promise<{ targets: string[]; complete: boolean }> {
  // One bounded page (no per-tick scan bound): candidates are paged in SQL, files batch-loaded,
  // and items without a slot on this profile are skipped before evaluation.
  const page = await collectHuntTargets(
    db,
    { domain: null, type: "cutoff" },
    null,
    maxTargets + 1,
    {
      policyOverride,
      onlyProfileId: profileId,
      maxScan: Number.POSITIVE_INFINITY,
    }
  );
  const targets = page.targets.map((target) =>
    target.representationSlot
      ? `${target.resourceRef}#${target.representationSlot}`
      : target.resourceRef
  );
  return {
    targets: targets.slice(0, maxTargets),
    complete: page.complete && targets.length <= maxTargets,
  };
}

/** Re-evaluate policy on each bounded Hunt tick; presence alone never implies cutoff completion. */
export async function listHuntTargets(
  db: Db,
  campaign: Pick<CampaignsTable, "domain" | "type">,
  after: string | null,
  limit: number
): Promise<HuntTarget[]> {
  return (await listHuntTargetPage(db, campaign, after, limit)).targets;
}

/**
 * The Hunt page contract: targets after the cursor in cursor order, `nextCursor` past everything
 * inspected and `complete` only when the scan reached the end of every domain.
 */
export async function listHuntTargetPage(
  db: Db,
  campaign: Pick<CampaignsTable, "domain" | "type">,
  after: string | null,
  limit: number,
  maxScan = HUNT_MAX_SCAN
): Promise<HuntTargetPage> {
  return collectHuntTargets(db, campaign, after, limit, { maxScan });
}

export type SeriesSearchTargetPage = HuntTargetPage;

/** One bounded scan, including progress past ineligible/present/excluded episodes. */
export async function listSeriesSearchTargets(
  db: Db,
  seriesIdentityId: string,
  after: string | null,
  limit = 50
): Promise<SeriesSearchTargetPage> {
  if (after !== null && !/^e:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?::r:.+)?$/.test(after))
    throw new Error("Invalid Series scan cursor");
  return collectHuntTargets(db, { domain: "series", type: "missing" }, after, limit, {
    scope: { seriesIdentityId },
  });
}

/** Reuse missing-slot truth at child execution, after backpressure or policy edits. */
export async function seriesSearchTargetStillWanted(
  db: Db,
  seriesIdentityId: string,
  target: Pick<HuntTarget, "resourceRef" | "representationSlot">
): Promise<boolean> {
  if (!target.resourceRef.startsWith("episode:")) return false;
  const result = await collectHuntTargets(db, { domain: "series", type: "missing" }, null, 50, {
    scope: {
      seriesIdentityId,
      episodeIdentityId: target.resourceRef.slice("episode:".length),
      representationSlot: target.representationSlot ?? "default",
    },
  });
  return result.targets.some(
    (candidate) =>
      candidate.resourceRef === target.resourceRef &&
      candidate.representationSlot === (target.representationSlot ?? "default")
  );
}
