import type { SecretBox } from "@mediarr/config";
import type { Db, DownloadClientsTable } from "@mediarr/database";
import { nowIso, recordConnectionCheck, sql } from "@mediarr/database";
import { toClientConfig, type AdapterRegistry, type ClientJob } from "@mediarr/download-clients";
import { categoryConfiguration, nativeCategoryBinding } from "./downloadReadiness.js";
import { clientStorageBinding, clientStorageEvidence } from "./clientReportedStorage.js";
import { recordUpgradeBudgetObservations } from "@mediarr/acquisition";

/**
 * P0E — download-client observation. Reads every enabled client (connection test + job list), and
 * records what the client itself reports: health from evidence and the complete observed queue,
 * including jobs Mediarr did not start. This is how Shadow Observe answers "what is downloading
 * right now, and who owns it?" before any adoption or cutover — read-only against the client, and
 * never deleting a row (a vanished job is marked `gone_at`).
 */

/** Categories/labels the donor apps use; a job carrying one is donor-owned unless a grab owns it. */
export const DONOR_CATEGORIES = new Set([
  "radarr",
  "sonarr",
  "tv-sonarr",
  "lidarr",
  "readarr",
  "mylar",
  "mylar3",
  "bazarr",
  "prowlarr",
  "movies",
  "tv",
  "music",
]);

export type ClientHealthState = "untested" | "healthy" | "failed";

export interface ClientObservation {
  clientId: string;
  name: string;
  kind: string;
  state: ClientHealthState;
  version: string | null;
  error: string | null;
  jobs: number;
  newJobs: number;
  goneJobs: number;
  ownership: { mediarr: number; donor: number; unknown: number };
}

export interface ObserveOptions {
  /** redacts credentials from adapter error messages before persistence */
  safeMessage: (error: unknown, config: ReturnType<typeof toClientConfig>) => string;
  signal?: AbortSignal;
}

/** Serializes adoption, release and queue ownership refresh for one client. */
export async function lockDownloadClientOwnership(trx: Db, clientId: string): Promise<void> {
  await trx.updateTable("download_clients").set({ priority: sql.ref("priority") })
    .where("id", "=", clientId).execute();
}

export async function observeDownloadClients(
  db: Db,
  registry: AdapterRegistry,
  secretBox: SecretBox | undefined,
  options: ObserveOptions
): Promise<ClientObservation[]> {
  const clients = await db
    .selectFrom("download_clients")
    .selectAll()
    .where("enabled", "=", 1)
    .orderBy("priority")
    .execute();
  const results: ClientObservation[] = [];
  for (const row of clients) {
    if (options.signal?.aborted) throw new Error("aborted");
    results.push(await observeOne(db, registry, secretBox, row, options));
  }
  return results;
}

async function observeOne(
  db: Db,
  registry: AdapterRegistry,
  secretBox: SecretBox | undefined,
  row: DownloadClientsTable,
  options: ObserveOptions
): Promise<ClientObservation> {
  const now = nowIso();
  const base: ClientObservation = {
    clientId: row.id,
    name: row.name,
    kind: row.kind,
    state: "failed",
    version: null,
    error: null,
    jobs: 0,
    newJobs: 0,
    goneJobs: 0,
    ownership: { mediarr: 0, donor: 0, unknown: 0 },
  };
  let config: ReturnType<typeof toClientConfig>;
  try {
    config = toClientConfig(row, secretBox);
  } catch (err) {
    base.error = `credentials could not be opened: ${err instanceof Error ? err.message : String(err)}`;
    await recordHealth(db, row.id, {
      state: "failed",
      error: base.error,
      version: null,
      jobCount: null,
      ok: false,
      now,
    });
    return base;
  }
  if (!registry.kinds().includes(row.kind)) {
    base.error = `no adapter for kind "${row.kind}"`;
    await recordHealth(db, row.id, {
      state: "failed",
      error: base.error,
      version: null,
      jobCount: null,
      ok: false,
      now,
    });
    return base;
  }
  const adapter = registry.get(row.kind);
  const categoryConfig = await categoryConfiguration(db, row.id);
  const categoryBinding = nativeCategoryBinding(row, categoryConfig);

  // 1. connection test → health evidence
  let accountExpiresAt: string | null = null;
  try {
    const test = await adapter.testConnection(config);
    accountExpiresAt = test.accountExpiresAt ?? null;
    if (!test.ok) {
      base.error = test.message ?? "connection test failed";
      await recordHealth(db, row.id, {
        state: "failed",
        error: base.error,
        version: test.version ?? null,
        jobCount: null,
        ok: false,
        now,
        accountExpiresAt,
      });
      return base;
    }
    base.version = test.version ?? null;
  } catch (err) {
    base.error = options.safeMessage(err, config);
    await recordHealth(db, row.id, {
      state: "failed",
      error: base.error,
      version: null,
      jobCount: null,
      ok: false,
      now,
    });
    return base;
  }

  // 2. queue observation → observed jobs (all categories, not only Mediarr's)
  let jobs: ClientJob[];
  try {
    jobs = await adapter.getJobs(config);
  } catch (err) {
    base.error = options.safeMessage(err, config);
    await recordHealth(db, row.id, {
      state: "failed",
      error: base.error,
      version: base.version,
      jobCount: null,
      ok: false,
      now,
    });
    return base;
  }
  base.state = "healthy";
  base.jobs = jobs.length;
  // Capacity is independently optional: an unavailable endpoint never falsifies queue health or
  // retains an old green capacity reading. Nothing here measures the Mediarr host filesystem.
  let storageEvidence: string;
  try {
    const folders = adapter.getStorage ? await adapter.getStorage(config) : [];
    storageEvidence = JSON.stringify(clientStorageEvidence.parse({ version: 1, observedAt: now,
      configBinding: clientStorageBinding(row), status: adapter.getStorage ? "reported" : "unsupported", folders }));
  } catch {
    storageEvidence = JSON.stringify({ version: 1, observedAt: now, configBinding: clientStorageBinding(row), status: "read-failed", folders: [] });
  }
  if (options.signal?.aborted) throw new Error("aborted");
  const currentClient = await db.selectFrom("download_clients").selectAll().where("id", "=", row.id).executeTakeFirst();
  const currentCategoryConfig = await categoryConfiguration(db, row.id);
  const nativeCategoryCurrent = currentClient && nativeCategoryBinding(currentClient, currentCategoryConfig) === categoryBinding;

  await db.transaction().execute(async (trx) => {
    // Adoption locks the same client before claiming a job. Read ownership under that lock so
    // a queue refresh cannot overwrite a claim that committed while the client was being read.
    await lockDownloadClientOwnership(trx, row.id);
    const grabs = await trx
      .selectFrom("grabs")
      .select(["id", "external_client_job_id"])
      .where("download_client_id", "=", row.id)
      .where("external_client_job_id", "is not", null)
      .execute();
    const grabByExternal = new Map(
      grabs.map((g) => [String(g.external_client_job_id).toLowerCase(), g.id])
    );
    const existing = await trx
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("client_id", "=", row.id)
      .where("gone_at", "is", null)
      .execute();
    // P0E retains observation history. Load a historical row only when the client actually reports
    // that identity again; an ever-growing gone history must not be decoded on every observation.
    const currentIds = jobs.map((job) => `${row.id}:${job.externalId}`);
    for (let offset = 0; offset < currentIds.length; offset += 500) {
      const returned = await trx.selectFrom("download_client_observed_jobs").selectAll()
        .where("client_id", "=", row.id).where("gone_at", "is not", null)
        .where("id", "in", currentIds.slice(offset, offset + 500)).execute();
      existing.push(...returned);
    }
    const existingById = new Map(existing.map((e) => [e.id, e]));
    const seen = new Set<string>();
    // Every two minutes each reported job was rewritten with its own commit, changed or not (375
    // jobs on live: about 270,000 writes a day). Only changed jobs are written; the others get their
    // "last seen" stamp in a few statements, and the pass commits once.
    const unchanged: string[] = [];
    const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null) || (a != null && b != null && String(a) === String(b));
    for (const job of jobs) {
      const id = `${row.id}:${job.externalId}`;
      seen.add(id);
      const grabId = grabByExternal.get(job.externalId.toLowerCase()) ?? null;
      const category = job.category?.toLowerCase() ?? null;
      const tags = (job.tags ?? []).map((t) => t.toLowerCase());
      const ownership: "mediarr" | "donor" | "unknown" = grabId
        ? "mediarr"
        : (category && DONOR_CATEGORIES.has(category)) || tags.some((t) => DONOR_CATEGORIES.has(t))
          ? "donor"
          : "unknown";
      base.ownership[ownership]++;
      const values = {
        client_id: row.id,
        external_id: job.externalId,
        name: job.name,
        state: job.state,
        progress: job.progress,
        size_bytes: job.sizeBytes,
        downloaded_bytes: job.downloadedBytes ?? null,
        uploaded_bytes: job.uploadedBytes,
        ratio: job.ratio,
        seeding: job.seeding ? 1 : 0,
        category: job.category,
        native_category_evidence: nativeCategoryCurrent && typeof job.nativeCategory === "string" && job.nativeCategory.length <= 256 && !/\p{Cc}/u.test(job.nativeCategory)
          ? JSON.stringify({ version: 1, category: job.nativeCategory, configBinding: categoryBinding }) : null,
        tags: job.tags ? JSON.stringify(job.tags) : null,
        save_path: job.savePath,
        content_path: job.contentPath,
        error_message: job.errorMessage,
        // OP038 / OP125: only what the client itself reports; absent stays null
        tracker_state: job.trackerState ? job.trackerState.slice(0, 300) : null,
        download_speed: job.downloadSpeedBytesPerSecond ?? null,
        queue_position: job.queuePosition ?? null,
        ownership,
        grab_id: grabId,
        last_seen_at: now,
        gone_at: null,
      };
      const prior = existingById.get(id);
      if (prior) {
        const changed = (Object.keys(values) as (keyof typeof values)[]).some(
          (key) => key !== "last_seen_at" && !same(values[key], (prior as Record<string, unknown>)[key])
        );
        if (!changed) {
          unchanged.push(id);
          continue;
        }
        await trx
          .updateTable("download_client_observed_jobs")
          .set(values)
          .where("id", "=", id)
          .execute();
      } else {
        base.newJobs++;
        await trx
          .insertInto("download_client_observed_jobs")
          .values({ id, first_seen_at: now, ...values })
          .execute();
      }
    }
    for (let start = 0; start < unchanged.length; start += 500)
      await trx
        .updateTable("download_client_observed_jobs")
        .set({ last_seen_at: now })
        .where("id", "in", unchanged.slice(start, start + 500))
        .execute();
    for (const prior of existing) {
      if (seen.has(prior.id) || prior.gone_at) continue;
      base.goneJobs++;
      await trx
        .updateTable("download_client_observed_jobs")
        .set({ gone_at: now })
        .where("id", "=", prior.id)
        .execute();
    }
  });
  await recordHealth(db, row.id, {
    state: "healthy",
    error: null,
    version: base.version,
    jobCount: jobs.length,
    ok: true,
    now,
    accountExpiresAt,
    storageEvidence,
  });
  await recordThroughputSample(db, row.id, jobs, now);
  if (nativeCategoryCurrent) await recordUpgradeBudgetObservations(db, row.id, now, clientStorageBinding(row));
  return base;
}

/** VI011: samples older than this are pruned; the strip draws the last 15 minutes. */
export const THROUGHPUT_KEEP_MS = 60 * 60 * 1000;

/** VI011: one total-speed sample per observation pass; null when no job reported a speed. */
export async function recordThroughputSample(db: Db, clientId: string, jobs: ClientJob[], now: string) {
  const speeds = jobs
    .map((job) => job.downloadSpeedBytesPerSecond)
    .filter((speed): speed is number => typeof speed === "number" && Number.isFinite(speed) && speed >= 0);
  const total = speeds.length > 0 ? Math.round(speeds.reduce((sum, speed) => sum + speed, 0)) : null;
  await db
    .insertInto("download_client_throughput_samples")
    .values({ client_id: clientId, sampled_at: now, download_bps: total })
    .onConflict((conflict) => conflict.columns(["client_id", "sampled_at"]).doUpdateSet({ download_bps: total }))
    .execute();
  await db
    .deleteFrom("download_client_throughput_samples")
    .where("client_id", "=", clientId)
    .where("sampled_at", "<", new Date(Date.parse(now) - THROUGHPUT_KEEP_MS).toISOString())
    .execute();
}

/** VI011: the last `windowMs` of samples per client, oldest first. */
export async function throughputSamples(
  db: Db,
  clientIds: string[],
  windowMs = 15 * 60 * 1000,
  now = Date.now()
): Promise<Map<string, { at: string; bps: number | null }[]>> {
  const out = new Map<string, { at: string; bps: number | null }[]>();
  if (clientIds.length === 0) return out;
  const rows = await db
    .selectFrom("download_client_throughput_samples")
    .select(["client_id", "sampled_at", "download_bps"])
    .where("client_id", "in", clientIds)
    .where("sampled_at", ">=", new Date(now - windowMs).toISOString())
    .orderBy("sampled_at", "asc")
    .execute();
  for (const row of rows) {
    const list = out.get(row.client_id) ?? [];
    list.push({ at: row.sampled_at, bps: row.download_bps === null ? null : Number(row.download_bps) });
    out.set(row.client_id, list);
  }
  return out;
}

export async function recordHealth(
  db: Db,
  clientId: string,
  input: {
    state: ClientHealthState;
    error: string | null;
    version: string | null;
    jobCount: number | null;
    ok: boolean;
    now: string;
    /** FE072: the account end the client reported in this test; undefined keeps the stored value */
    accountExpiresAt?: string | null;
    /** Undefined preserves evidence during connection-only tests; explicit reads replace it. */
    storageEvidence?: string;
  }
): Promise<void> {
  const existing = await db
    .selectFrom("download_client_health")
    .select(["last_ok_at"])
    .where("client_id", "=", clientId)
    .executeTakeFirst();
  const values = {
    state: input.state,
    version: input.version,
    last_test_at: input.now,
    last_ok_at: input.ok ? input.now : (existing?.last_ok_at ?? null),
    last_error: input.error,
    job_count: input.jobCount,
    updated_at: input.now,
    ...(input.accountExpiresAt !== undefined ? { account_expires_at: input.accountExpiresAt } : {}),
    ...(input.storageEvidence !== undefined ? { storage_evidence: input.storageEvidence } : {}),
  };
  if (existing)
    await db
      .updateTable("download_client_health")
      .set(values)
      .where("client_id", "=", clientId)
      .execute();
  else
    await db
      .insertInto("download_client_health")
      .values({ client_id: clientId, ...values })
      .execute();
  // FE075: hourly health history for the 30-day strip on System
  await recordConnectionCheck(db, "download-client", clientId, input.ok, new Date(input.now));
}
