import { randomUUID } from "node:crypto";
import type { Db, SeedContractsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { ClientJob, SeedGoal } from "./types.js";

export interface SeedObligations {
  minRatio: number | null;
  minSeedTimeSeconds: number | null;
  packMinSeedTimeSeconds: number | null;
}

/**
 * Effective seeding obligation = the STRICTER of indexer/tracker policy and user policy per
 * dimension (a private tracker's rules are never relaxed by user settings).
 */
export function mergeObligations(
  indexerPolicy: Partial<SeedObligations>,
  userPolicy: Partial<SeedObligations>
): SeedObligations {
  const stricter = (a: number | null | undefined, b: number | null | undefined): number | null => {
    if (a == null) return b ?? null;
    if (b == null) return a;
    return Math.max(a, b);
  };
  return {
    minRatio: stricter(indexerPolicy.minRatio, userPolicy.minRatio),
    minSeedTimeSeconds: stricter(indexerPolicy.minSeedTimeSeconds, userPolicy.minSeedTimeSeconds),
    packMinSeedTimeSeconds: stricter(
      indexerPolicy.packMinSeedTimeSeconds,
      userPolicy.packMinSeedTimeSeconds
    ),
  };
}

/** A torrent grab's obligation: its indexer's seed rules merged with the user's seeding policy. */
export function grabSeedObligations(
  indexer:
    | { seed_ratio: number | null; seed_time_minutes: number | null; pack_seed_time_minutes: number | null }
    | null
    | undefined,
  userPolicy: { minRatio?: number | null; minSeedTimeSeconds?: number | null } | undefined
): SeedObligations {
  return mergeObligations(
    {
      minRatio: indexer?.seed_ratio ?? null,
      minSeedTimeSeconds: indexer?.seed_time_minutes != null ? indexer.seed_time_minutes * 60 : null,
      packMinSeedTimeSeconds:
        indexer?.pack_seed_time_minutes != null ? indexer.pack_seed_time_minutes * 60 : null,
    },
    {
      minRatio: userPolicy?.minRatio ?? null,
      minSeedTimeSeconds: userPolicy?.minSeedTimeSeconds ?? null,
      packMinSeedTimeSeconds: null,
    }
  );
}

function requiredSeconds(
  contract: Pick<SeedContractsTable, "min_seed_time_seconds" | "pack_min_seed_time_seconds">,
  isPack?: boolean
) {
  const normal = contract.min_seed_time_seconds;
  const pack = contract.pack_min_seed_time_seconds;
  if (!isPack || pack == null) return normal;
  // A tracker pack rule cannot weaken a stricter general/user minimum.
  return normal == null ? pack : Math.max(normal, pack);
}

/**
 * A contract is satisfied when EVERY configured dimension is met (ratio AND seed time where both
 * are set — the conservative reading; a tracker demanding both must get both). A contract with
 * no configured dimensions is never auto-satisfied: cleanup then requires explicit user action.
 */
export function isContractSatisfied(
  contract: Pick<SeedContractsTable, "min_ratio" | "min_seed_time_seconds" | "pack_min_seed_time_seconds">,
  job: Pick<ClientJob, "ratio" | "seedingTimeSeconds">,
  options: { isPack?: boolean } = {}
): boolean {
  const dimensions: boolean[] = [];
  if (contract.min_ratio != null) {
    dimensions.push(job.ratio != null && Number.isFinite(job.ratio) && job.ratio >= contract.min_ratio);
  }
  const timeRequirement = requiredSeconds(contract, options.isPack);
  if (timeRequirement != null) {
    dimensions.push(job.seedingTimeSeconds != null && Number.isFinite(job.seedingTimeSeconds) &&
      job.seedingTimeSeconds >= timeRequirement);
  }
  if (dimensions.length === 0) return false; // no obligations configured → never auto-eligible
  return dimensions.every(Boolean);
}

/**
 * The goal handed to the client for one contract. The seed time is the STRICTER of the general and
 * pack minimum (seeding longer than a tracker asks is always safe; shorter never is). Null when the
 * contract has no dimension at all: then the client's own limits stay untouched.
 */
export function seedGoalFromContract(
  contract: Pick<SeedContractsTable, "min_ratio" | "min_seed_time_seconds" | "pack_min_seed_time_seconds">
): SeedGoal | null {
  const valid = (value: number | null) => (value != null && Number.isFinite(value) && value > 0 ? value : null);
  const ratio = valid(contract.min_ratio);
  const normal = valid(contract.min_seed_time_seconds);
  const pack = valid(contract.pack_min_seed_time_seconds);
  const time = normal == null ? pack : pack == null ? normal : Math.max(normal, pack);
  if (ratio == null && time == null) return null;
  return { minRatio: ratio, minSeedTimeSeconds: time };
}

/**
 * How each supported torrent client receives seeding goals. `per-torrent`: applied and re-asserted
 * by the seed handoff job; `at-add`: sent with the torrent when it is added; `none`: the client has
 * no seed-limit API Mediarr can drive, so it seeds under its own settings and only Mediarr's cleanup
 * gate protects the goal.
 */
export const SEED_HANDOFF_SUPPORT: Record<string, { mode: "per-torrent" | "at-add" | "none"; note: string }> = {
  qbittorrent: { mode: "per-torrent", note: "ratio and seeding-time share limits per torrent" },
  transmission: { mode: "per-torrent", note: "per-torrent ratio limit; no seed-time limit, so time goals keep seeding" },
  deluge: { mode: "per-torrent", note: "per-torrent stop ratio; no seed-time option, so time goals keep seeding" },
  aria2: { mode: "at-add", note: "seed-ratio/seed-time are add-time options; aria2 cannot change them on an active download" },
  rtorrent: { mode: "none", note: "seeding limits are ratio groups in rtorrent.rc, not a per-torrent RPC" },
  flood: { mode: "none", note: "Flood's API exposes no per-torrent seeding limits" },
  realdebrid: { mode: "none", note: "a debrid service downloads on its own servers and never seeds" },
  blackhole: { mode: "none", note: "a watch folder has no API; the receiving client's settings apply" },
};

export class SeedContractStore {
  constructor(private readonly db: Db) {}

  async create(grabId: string, obligations: SeedObligations, source: string): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto("seed_contracts")
      .values({
        id,
        grab_id: grabId,
        min_ratio: obligations.minRatio,
        min_seed_time_seconds: obligations.minSeedTimeSeconds,
        pack_min_seed_time_seconds: obligations.packMinSeedTimeSeconds,
        source,
        created_at: nowIso(),
        satisfied_at: null,
      })
      .execute();
    return id;
  }

  /**
   * Record the grab's contract unless it already has one. A dispatch and a poller adoption of the
   * same intent can both reach this point; the first contract stands and neither side fails.
   */
  async ensure(grabId: string, obligations: SeedObligations, source: string): Promise<void> {
    await this.db
      .insertInto("seed_contracts")
      .values({
        id: randomUUID(),
        grab_id: grabId,
        min_ratio: obligations.minRatio,
        min_seed_time_seconds: obligations.minSeedTimeSeconds,
        pack_min_seed_time_seconds: obligations.packMinSeedTimeSeconds,
        source,
        created_at: nowIso(),
        satisfied_at: null,
      })
      .onConflict((conflict) => conflict.column("grab_id").doNothing())
      .execute();
  }

  async getByGrab(grabId: string): Promise<SeedContractsTable | undefined> {
    return this.db
      .selectFrom("seed_contracts")
      .selectAll()
      .where("grab_id", "=", grabId)
      .executeTakeFirst();
  }

  async markSatisfied(id: string): Promise<void> {
    await this.db
      .updateTable("seed_contracts")
      .set({ satisfied_at: nowIso() })
      .where("id", "=", id)
      .where("satisfied_at", "is", null)
      .execute();
  }

  /**
   * The single cleanup-eligibility gate: a Mediarr-owned torrent may be removed from the client
   * (with data) only when it has been imported AND its seed contract is satisfied. Fail closed
   * on any missing piece.
   */
  async isCleanupEligible(
    grab: { id: string; status: string },
    job: Pick<ClientJob, "ratio" | "seedingTimeSeconds"> | null,
    options: { isPack?: boolean } = {}
  ): Promise<{ eligible: boolean; reason: string }> {
    if (grab.status !== "imported") {
      return { eligible: false, reason: `grab is "${grab.status}", not imported` };
    }
    const contract = await this.getByGrab(grab.id);
    if (!contract) return { eligible: false, reason: "no seed contract recorded — refusing cleanup" };
    if (contract.source === "migration-adoption" || contract.source === "migration-adoption-released") return { eligible: false, reason: "donor seeding obligations are unknown — adopted source is held until explicit obligation review" };
    if (contract.satisfied_at) return { eligible: true, reason: "contract already satisfied" };
    if (!job) return { eligible: false, reason: "client job not visible — cannot verify obligations" };
    if (isContractSatisfied(contract, job, options)) {
      await this.markSatisfied(contract.id);
      return { eligible: true, reason: "obligations met" };
    }
    return {
      eligible: false,
      reason: `seeding obligations outstanding (ratio ${job.ratio ?? "?"}/${contract.min_ratio ?? "-"}, time ${job.seedingTimeSeconds ?? "?"}s/${requiredSeconds(contract, options.isPack) ?? "-"}s)`,
    };
  }
}
