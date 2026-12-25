import { createHash } from "node:crypto";
import { nowIso, type Db, type DownloadClientsTable } from "@mediarr/database";
import {
  SEED_HANDOFF_SUPPORT,
  seedGoalFromContract,
  type ClientConfig,
  type DownloadClientAdapter,
  type SeedGoal,
} from "@mediarr/download-clients";
import type { EffectCapability } from "@mediarr/effects";

/**
 * Seed handoff (Prowlarr row "Seedgedrag bij de ingestelde clients"): every open seed contract of a
 * torrent Mediarr grabbed is handed to the client that holds it, so the indexer/profile goal holds
 * while Mediarr is down and no lower client-wide limit can cut it short.
 *
 * Restart behaviour:
 * - Mediarr restart: goals live in `seed_contracts`; receipts carry the process boot id, so the
 *   first pass of a new process re-reads every open contract and re-applies it once.
 * - Client restart: qBittorrent, Transmission and Deluge keep per-torrent limits in their resume
 *   data; the job also re-asserts every receipt after REASSERT_MS, so a client that lost them
 *   (re-added torrent, reset state) is corrected within that window.
 */
export const SEED_HANDOFF_JOB = "downloads.seed-handoff";
export const SEED_HANDOFF_REASSERT_MS = 6 * 60 * 60 * 1000;
const RECEIPT_PREFIX = "seed.handoff:";
const OPEN_STATUSES = ["sent", "downloading", "completed", "imported"] as const;

export interface SeedHandoffReceipt {
  version: 1;
  fingerprint: string;
  status: "applied" | "failed" | "unsupported" | "at-add";
  clientId: string;
  bootId: string;
  at: string;
  enforcement?: "stops-at-goal" | "keeps-seeding";
  native?: Record<string, string | number | boolean>;
  detail?: string;
}

export interface SeedHandoffDeps {
  db: Db;
  adapterFor: (kind: string) => DownloadClientAdapter | null;
  configFor: (client: DownloadClientsTable) => ClientConfig;
  /** EXTERNAL_MUTATION grant for the client call; null when the runtime mode withholds it */
  authorizeExternal: () => Promise<EffectCapability | null>;
  /** DB_MUTATE grant for the receipt write, checked inside its transaction */
  authorizeRecord: (trx: Db) => Promise<EffectCapability | null>;
  /** identifies this process; a receipt from an earlier process is re-applied once */
  bootId: string;
  now?: () => Date;
  reassertMs?: number;
}

export interface SeedHandoffResult {
  applied: number;
  reasserted: number;
  unchanged: number;
  unsupported: number;
  failed: number;
  skipped?: string;
}

export const seedHandoffReceiptKey = (contractId: string) => `${RECEIPT_PREFIX}${contractId}`;

export function seedHandoffFingerprint(goal: SeedGoal, clientId: string, externalId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([goal.minRatio, goal.minSeedTimeSeconds, clientId, externalId.toLowerCase()]))
    .digest("hex");
}

export async function readSeedHandoffReceipt(db: Db, contractId: string): Promise<SeedHandoffReceipt | null> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", seedHandoffReceiptKey(contractId))
    .executeTakeFirst();
  if (!row) return null;
  try {
    const value = JSON.parse(row.value) as SeedHandoffReceipt;
    return value?.version === 1 && typeof value.fingerprint === "string" ? value : null;
  } catch {
    return null;
  }
}

async function writeReceipt(deps: SeedHandoffDeps, contractId: string, receipt: SeedHandoffReceipt): Promise<boolean> {
  return deps.db.transaction().execute(async (trx) => {
    if (!(await deps.authorizeRecord(trx))) return false;
    const key = seedHandoffReceiptKey(contractId), value = JSON.stringify(receipt), at = nowIso();
    await trx
      .insertInto("app_settings")
      .values({ key, value, updated_at: at })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: at }))
      .execute();
    return true;
  });
}

const bounded = (message: string) => (message.length > 200 ? `${message.slice(0, 199)}…` : message);

/** One pass: hand every open goal to its client when new, changed, stale or from an earlier boot. */
export async function runSeedHandoff(deps: SeedHandoffDeps): Promise<SeedHandoffResult> {
  const now = deps.now ?? (() => new Date());
  const reassertMs = deps.reassertMs ?? SEED_HANDOFF_REASSERT_MS;
  const result: SeedHandoffResult = { applied: 0, reasserted: 0, unchanged: 0, unsupported: 0, failed: 0 };
  const open = await deps.db
    .selectFrom("seed_contracts")
    .innerJoin("grabs", "grabs.id", "seed_contracts.grab_id")
    .innerJoin("download_clients", "download_clients.id", "grabs.download_client_id")
    .selectAll("download_clients")
    .select([
      "seed_contracts.id as contractId",
      "seed_contracts.min_ratio as minRatio",
      "seed_contracts.min_seed_time_seconds as minSeedTime",
      "seed_contracts.pack_min_seed_time_seconds as packMinSeedTime",
      "grabs.external_client_job_id as externalId",
    ])
    .where("seed_contracts.satisfied_at", "is", null)
    // donor-adopted torrents have unknown obligations and stay under explicit review
    .where("seed_contracts.source", "=", "merged")
    .where("grabs.status", "in", [...OPEN_STATUSES])
    .where("grabs.external_client_job_id", "is not", null)
    .where("download_clients.enabled", "=", 1)
    .orderBy("seed_contracts.created_at")
    .limit(2000)
    .execute();

  let capability: EffectCapability | null | undefined;
  for (const row of open) {
    const goal = seedGoalFromContract({
      min_ratio: row.minRatio,
      min_seed_time_seconds: row.minSeedTime,
      pack_min_seed_time_seconds: row.packMinSeedTime,
    });
    if (!goal || !row.externalId) continue;
    const { contractId, minRatio: _r, minSeedTime: _t, packMinSeedTime: _p, externalId, ...client } = row;
    const fingerprint = seedHandoffFingerprint(goal, client.id, externalId);
    const receipt = await readSeedHandoffReceipt(deps.db, contractId);
    const adapter = deps.adapterFor(client.kind);
    const base = { version: 1 as const, fingerprint, clientId: client.id, bootId: deps.bootId, at: now().toISOString() };
    if (!adapter?.applySeedGoal || !adapter.capabilities.supportsSeedPolicy) {
      const support = SEED_HANDOFF_SUPPORT[client.kind];
      const status = support?.mode === "at-add" ? "at-add" : "unsupported";
      result.unsupported++;
      if (receipt?.fingerprint !== fingerprint || receipt.status !== status)
        await writeReceipt(deps, contractId, { ...base, status, detail: support?.note ?? "client has no seed-limit API" });
      continue;
    }
    const due =
      !receipt ||
      receipt.fingerprint !== fingerprint ||
      receipt.status !== "applied" ||
      receipt.bootId !== deps.bootId ||
      now().getTime() - Date.parse(receipt.at) >= reassertMs;
    if (!due) {
      result.unchanged++;
      continue;
    }
    if (capability === undefined) capability = await deps.authorizeExternal();
    // Withheld for every client alike: nothing is recorded, the next allowed pass applies it.
    if (!capability) return { ...result, skipped: "external changes are suppressed" };
    try {
      const handed = await adapter.applySeedGoal(capability, deps.configFor(client), externalId, goal);
      await writeReceipt(deps, contractId, { ...base, status: "applied", enforcement: handed.enforcement, native: handed.native });
      if (receipt?.status === "applied" && receipt.fingerprint === fingerprint) result.reasserted++;
      else result.applied++;
    } catch (error) {
      result.failed++;
      await writeReceipt(deps, contractId, {
        ...base,
        status: "failed",
        detail: bounded(error instanceof Error ? error.message : String(error)),
      });
    }
  }

  // Receipts of contracts that are satisfied, released or gone are own bookkeeping: drop them.
  const openIds = new Set(open.map((row) => row.contractId));
  const stale = (
    await deps.db
      .selectFrom("app_settings")
      .select("key")
      .where("key", "like", `${RECEIPT_PREFIX}%`)
      .limit(5000)
      .execute()
  )
    .map((row) => row.key)
    .filter((key) => !openIds.has(key.slice(RECEIPT_PREFIX.length)));
  if (stale.length > 0 && open.length < 2000)
    await deps.db.transaction().execute(async (trx) => {
      if (!(await deps.authorizeRecord(trx))) return;
      for (let i = 0; i < stale.length; i += 200)
        await trx.deleteFrom("app_settings").where("key", "in", stale.slice(i, i + 200)).execute();
    });
  return result;
}
