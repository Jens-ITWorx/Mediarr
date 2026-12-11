import { randomUUID } from "node:crypto";
import type { Db, SeedContractsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { ClientJob } from "./types.js";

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
    dimensions.push(job.ratio != null && job.ratio >= contract.min_ratio);
  }
  const timeRequirement =
    options.isPack && contract.pack_min_seed_time_seconds != null
      ? contract.pack_min_seed_time_seconds
      : contract.min_seed_time_seconds;
  if (timeRequirement != null) {
    dimensions.push(job.seedingTimeSeconds != null && job.seedingTimeSeconds >= timeRequirement);
  }
  if (dimensions.length === 0) return false; // no obligations configured → never auto-eligible
  return dimensions.every(Boolean);
}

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
      reason: `seeding obligations outstanding (ratio ${job.ratio ?? "?"}/${contract.min_ratio ?? "-"}, time ${job.seedingTimeSeconds ?? "?"}s/${contract.min_seed_time_seconds ?? "-"}s)`,
    };
  }
}
