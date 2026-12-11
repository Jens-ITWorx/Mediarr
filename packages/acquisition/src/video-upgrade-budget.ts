import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { containExistingPath, statIdentity } from "@mediarr/storage";
import { videoAssetFingerprint, videoCandidateDigest, videoSubjectAssets, type VideoUpgradeAdmission, type VideoHistoryCandidate } from "./video-upgrade-admission.js";

export const VIDEO_UPGRADE_BUDGET_KEY = "video.upgradeBudget";
export interface VideoUpgradeBudgetPolicy { weeklyLimitBytes: number | null; enabledAt: string | null }
const safeBytes = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function parseVideoUpgradeBudgetPolicy(raw: string | undefined): VideoUpgradeBudgetPolicy & { valid: boolean } {
  if (raw === undefined) return { weeklyLimitBytes: null, enabledAt: null, valid: true };
  try {
    const value = JSON.parse(raw) as VideoUpgradeBudgetPolicy;
    if (value && (value.weeklyLimitBytes === null || (safeBytes(value.weeklyLimitBytes) && value.weeklyLimitBytes > 0 &&
        typeof value.enabledAt === "string" && Number.isFinite(Date.parse(value.enabledAt)) && new Date(value.enabledAt).toISOString() === value.enabledAt)))
      return { weeklyLimitBytes: value.weeklyLimitBytes, enabledAt: value.enabledAt ?? null, valid: true };
  } catch { /* malformed configuration never disables an enabled budget by accident */ }
  return { weeklyLimitBytes: null, enabledAt: null, valid: false };
}
export function upgradeBudgetWeek(now = new Date()) {
  const start = new Date(now); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  return { weekStart: start.toISOString(), resetsAt: new Date(start.getTime() + 7 * 86400_000).toISOString(), timeZone: "UTC" as const };
}
/** Shared with the configuration writer. Empty SQLite fixtures acquire a real writer too. */
export async function withVideoUpgradeBudgetLock<T>(db: Db, work: (trx: Db) => Promise<T>): Promise<T> {
  const run = async (trx: Db) => {
    if (isPostgresDb(trx)) await sql`select pg_advisory_xact_lock(hashtext('mediarr.video-upgrade-budget'))`.execute(trx);
    else {
      const key = "video.upgradeBudget.lock";
      await trx.insertInto("app_settings").values({ key, value: "1", updated_at: nowIso() }).onConflict(c => c.column("key").doNothing()).execute();
      await trx.updateTable("app_settings").set({ value: sql.ref("value") }).where("key", "=", key).execute();
    }
    return work(trx);
  };
  return db.isTransaction ? run(db) : db.transaction().execute(run);
}
export async function readVideoUpgradeBudget(db: Db, now = new Date(), policySnapshot?: { value: string } | null) {
  const row = policySnapshot === undefined ? await db.selectFrom("app_settings").select("value").where("key", "=", VIDEO_UPGRADE_BUDGET_KEY).executeTakeFirst() : policySnapshot;
  const policy = parseVideoUpgradeBudgetPolicy(row?.value), week = upgradeBudgetWeek(now);
  const base = { ...week, enabled: policy.weeklyLimitBytes !== null || !policy.valid, valid: policy.valid, weeklyLimitBytes: policy.weeklyLimitBytes,
    accounting: "payload-byte-admission" as const, coverage: "admissions-since-enabled" as const };
  if (!base.enabled) return { ...base, chargedBytes: 0, reservedBytes: 0, recordedDownloadedBytes: 0, remainingBytes: null, legacyActiveUnaccounted: false, exhausted: false };
  const aggregate = await sql<{ charged: number | string; reserved: number | string; observed: number | string }>`select
    coalesce(sum(case when r.observed_bytes > r.reserved_bytes then r.observed_bytes else r.reserved_bytes end),0) charged,
    coalesce(sum(r.reserved_bytes),0) reserved, coalesce(sum(r.observed_bytes),0) observed
    from video_upgrade_budget_reservations r join grabs g on g.id=r.grab_id
    where r.state <> 'released' and (r.week_start = ${week.weekStart} or (r.week_start < ${week.weekStart}
      and (g.status not in ('failed','abandoned','imported','completed') or g.completed_at >= ${week.weekStart})))`.execute(db);
  const chargedBytes = Number(aggregate.rows[0]?.charged), reservedBytes = Number(aggregate.rows[0]?.reserved), recordedDownloadedBytes = Number(aggregate.rows[0]?.observed);
  const valid = base.valid && [chargedBytes, reservedBytes, recordedDownloadedBytes].every(safeBytes);
  // A pre-existing live video grab without a ledger cannot be declared free historical traffic.
  // It does not block a proven empty new slot; upgrade admission waits for reconciliation.
  const legacy = await db.selectFrom("grabs as g").select("g.id")
    .where("g.status", "not in", ["failed", "abandoned", "imported", "completed"])
    .where("g.grabbed_at", "<", policy.enabledAt ?? now.toISOString())
    .where(eb => eb.or([eb("g.resource_ref", "like", "movie:%"), eb("g.resource_ref", "like", "episode:%"), eb("g.resource_ref", "like", "season:%")]))
    .where(eb => eb.not(eb.exists(eb.selectFrom("video_upgrade_budget_reservations as r").select("r.grab_id").whereRef("r.grab_id", "=", "g.id"))))
    .limit(1).executeTakeFirst();
  return { ...base, valid, chargedBytes: valid ? chargedBytes : null, reservedBytes: valid ? reservedBytes : null,
    recordedDownloadedBytes: valid ? recordedDownloadedBytes : null, remainingBytes: valid && policy.weeklyLimitBytes !== null ? Math.max(0, policy.weeklyLimitBytes - chargedBytes) : null,
    legacyActiveUnaccounted: !!legacy, exhausted: !valid || (policy.weeklyLimitBytes !== null && chargedBytes >= policy.weeklyLimitBytes) };
}
export type UpgradeBudgetProof = { kind: "new" } | { kind: "unknown" } | { kind: "upgrade"; witness: VideoUpgradeAdmission };
/** An admission witness is advisory until its exact canonical scope, root, active claims and current
 * filesystem identity have been reproved. An empty arbitrary file query is never a new-slot proof.
 */
export async function proveVideoUpgradeBudget(db: Db, input: { resourceRef: string; representationId: string | null; slotKey: string | null;
  candidate: VideoHistoryCandidate; witness: VideoUpgradeAdmission | null; rootPath: string | null }): Promise<UpgradeBudgetProof> {
  const [kind, id] = input.resourceRef.split(":");
  if (!id || !["movie", "episode"].includes(kind ?? "")) return { kind: "unknown" };
  if (kind === "movie") {
    const owners = await db.selectFrom("movies as m").innerJoin("movie_editions as e", "e.movie_identity_id", "m.identity_id")
      .select("e.id").where("m.identity_id", "=", id).where("e.is_default", "=", 1).limit(2).execute();
    if (owners.length !== 1) return { kind: "unknown" };
  } else if (!await db.selectFrom("episodes as e").innerJoin("series as s", "s.identity_id", "e.series_identity_id").select("e.identity_id").where("e.identity_id", "=", id).executeTakeFirst()) return { kind: "unknown" };
  let scope: { representationId: string | null; slotKey: string | null } | null = null;
  if (input.representationId) {
    const row = kind === "movie"
      ? await db.selectFrom("movie_representations as r").innerJoin("movie_editions as e", "e.id", "r.edition_id")
        .select(["r.id", "r.slot_key"]).where("e.movie_identity_id", "=", id).where("r.id", "=", input.representationId).executeTakeFirst()
      : await db.selectFrom("episode_representations").select(["id", "slot_key"]).where("episode_identity_id", "=", id).where("id", "=", input.representationId).executeTakeFirst();
    if (row && row.slot_key === input.slotKey) scope = { representationId: row.id, slotKey: row.slot_key };
  } else if (input.slotKey === null || input.slotKey === "default") {
    const canonical = kind === "movie"
      ? await db.selectFrom("movie_representations as r").innerJoin("movie_editions as e", "e.id", "r.edition_id").select("r.id").where("e.movie_identity_id", "=", id).limit(1).executeTakeFirst()
      : await db.selectFrom("episode_representations").select("id").where("episode_identity_id", "=", id).limit(1).executeTakeFirst();
    const owner = await db.selectFrom("media_identities").select("kind").where("id", "=", id).executeTakeFirst();
    if (!canonical && owner?.kind === kind) scope = { representationId: null, slotKey: null };
  }
  if (!scope) return { kind: "unknown" };
  const assets = await videoSubjectAssets(db, input.resourceRef, scope.slotKey, scope.representationId);
  if (assets.length > 64) return { kind: "unknown" };
  if (!assets.length) {
    // Compatibility-only files are still a real baseline for an empty default representation.
    if (scope.representationId && scope.slotKey === "default" && (await videoSubjectAssets(db, input.resourceRef, null)).length) return { kind: "unknown" };
    return { kind: "new" };
  }
  const witness = input.witness;
  if (!input.rootPath || !witness || witness.reason === "classification_unknown" || witness.resourceRef !== input.resourceRef ||
      witness.representationId !== input.representationId || witness.slotKey !== (input.slotKey ?? "default") ||
      witness.candidateDigest !== videoCandidateDigest(input.candidate) || witness.baseline.length !== assets.length ||
      assets.some(asset => !witness.baseline.some(old => old.id === asset.id && old.fingerprint === videoAssetFingerprint(asset)))) return { kind: "unknown" };
  const claims = await sql<{ id: string }>`select f.id from file_assets f where f.id in (${sql.join(assets.map(asset => asset.id))})
    and exists(select 1 from ownership_claims c join physical_files p on p.id=c.physical_file_id where c.owner_kind='library'
      and c.owner_ref=f.id and c.active=1 and c.path=f.path and p.device_id=f.device_id and p.inode=f.inode and p.size_bytes=f.size_bytes)`.execute(db);
  if (new Set(claims.rows.map(row => row.id)).size !== assets.length) return { kind: "unknown" };
  try {
    for (const asset of assets) {
      if (!(await containExistingPath(input.rootPath, asset.path))) return { kind: "unknown" };
      const file = await lstat(asset.path); if (!file.isFile() || file.isSymbolicLink()) return { kind: "unknown" };
      const current = await statIdentity(asset.path);
      if (current.deviceId !== asset.device_id || current.inode !== asset.inode || current.sizeBytes !== Number(asset.size_bytes) || current.mtime !== asset.mtime) return { kind: "unknown" };
    }
  } catch { return { kind: "unknown" }; }
  return { kind: "upgrade", witness };
}
export interface UpgradeBudgetDecision { admitted: boolean; reason: "disabled" | "new-slot" | "reserved" | "unproven-upgrade" | "unknown-size" | "legacy-active" | "weekly-limit" | "invalid-budget"; retryAt: string | null }
/** Cheap admission quote before indexer prefetch. It never replaces the serialized final reserve. */
export async function quoteVideoUpgradeBudget(db: Db, sizeBytes: number | null, prove: (connection: Db) => Promise<UpgradeBudgetProof>): Promise<UpgradeBudgetDecision> {
  const summary = await readVideoUpgradeBudget(db);
  if (!summary.enabled) return { admitted: true, reason: "disabled", retryAt: null };
  const proof = await prove(db);
  if (proof.kind === "new") return { admitted: true, reason: "new-slot", retryAt: null };
  if (!summary.valid) return { admitted: false, reason: "invalid-budget", retryAt: null };
  if (proof.kind !== "upgrade") return { admitted: false, reason: "unproven-upgrade", retryAt: null };
  if (!safeBytes(sizeBytes) || sizeBytes <= 0) return { admitted: false, reason: "unknown-size", retryAt: null };
  if (summary.legacyActiveUnaccounted) return { admitted: false, reason: "legacy-active", retryAt: null };
  if (summary.remainingBytes === null || sizeBytes > summary.remainingBytes) return { admitted: false, reason: "weekly-limit", retryAt: summary.resetsAt };
  return { admitted: true, reason: "reserved", retryAt: null };
}

/** Durable intent is recorded immediately before the external attempt. Unknown outcomes are never
 * refunded; only a later typed no-add-effect rejection can release the exact bound reservation.
 */
export async function reserveVideoUpgradeBudget(db: Db, input: { grabId: string; sizeBytes: number | null; prove: (trx: Db) => Promise<UpgradeBudgetProof>; now?: Date }): Promise<UpgradeBudgetDecision> {
  return withVideoUpgradeBudgetLock(db, async trx => {
    const now = input.now ?? new Date(), row = await trx.selectFrom("app_settings").select("value").where("key", "=", VIDEO_UPGRADE_BUDGET_KEY).executeTakeFirst();
    const policy = parseVideoUpgradeBudgetPolicy(row?.value);
    if (policy.valid && policy.weeklyLimitBytes === null) return { admitted: true, reason: "disabled", retryAt: null };
    const proof = await input.prove(trx);
    if (proof.kind === "new") return { admitted: true, reason: "new-slot", retryAt: null };
    if (!policy.valid) return { admitted: false, reason: "invalid-budget", retryAt: null };
    if (proof.kind !== "upgrade") return { admitted: false, reason: "unproven-upgrade", retryAt: null };
    if (!safeBytes(input.sizeBytes) || input.sizeBytes <= 0) return { admitted: false, reason: "unknown-size", retryAt: null };
    const grab = await trx.selectFrom("grabs").selectAll().where("id", "=", input.grabId).executeTakeFirst();
    if (!grab || grab.status !== "dispatching" || grab.resource_ref !== proof.witness.resourceRef) return { admitted: false, reason: "unproven-upgrade", retryAt: null };
    const existing = await trx.selectFrom("video_upgrade_budget_reservations").selectAll().where("grab_id", "=", input.grabId).executeTakeFirst();
    if (existing) {
      const stable = (witness: VideoUpgradeAdmission) => JSON.stringify([witness.resourceRef, witness.representationId, witness.slotKey, witness.candidateDigest, witness.targetDigest, witness.policyDigest, witness.baseline]);
      let same = false; try { same = stable(JSON.parse(existing.witness) as VideoUpgradeAdmission) === stable(proof.witness); } catch { /* unknown */ }
      return { admitted: existing.state !== "released" && Number(existing.reserved_bytes) === input.sizeBytes && same, reason: "reserved", retryAt: null };
    }
    // This grab is only the still-unattempted intent, so exclude it from the legacy coverage check.
    const summary = await readVideoUpgradeBudget(trx, now);
    const otherLegacy = summary.legacyActiveUnaccounted ? await trx.selectFrom("grabs as g").select("g.id").where("g.id", "!=", input.grabId)
      .where("g.status", "not in", ["failed", "abandoned", "imported", "completed"])
      .where("g.grabbed_at", "<", policy.enabledAt ?? now.toISOString())
      .where(eb => eb.or([eb("g.resource_ref", "like", "movie:%"), eb("g.resource_ref", "like", "episode:%"), eb("g.resource_ref", "like", "season:%")]))
      .where(eb => eb.not(eb.exists(eb.selectFrom("video_upgrade_budget_reservations as r").select("r.grab_id").whereRef("r.grab_id", "=", "g.id")))).limit(1).executeTakeFirst() : null;
    if (otherLegacy) return { admitted: false, reason: "legacy-active", retryAt: null };
    if (!summary.valid || summary.chargedBytes === null || policy.weeklyLimitBytes === null) return { admitted: false, reason: "invalid-budget", retryAt: null };
    if (input.sizeBytes > policy.weeklyLimitBytes - summary.chargedBytes) return { admitted: false, reason: "weekly-limit", retryAt: summary.resetsAt };
    const at = now.toISOString();
    await trx.insertInto("video_upgrade_budget_reservations").values({ grab_id: grab.id, resource_ref: grab.resource_ref!,
      representation_slot_id: grab.representation_slot_id, representation_slot_key: grab.representation_slot_key, week_start: summary.weekStart,
      reserved_bytes: input.sizeBytes, observed_bytes: null, observation_at: null, observation_binding: null, state: "attempt_intent",
      witness: JSON.stringify(proof.witness), reserved_at: at, attempted_at: at, released_at: null, updated_at: at }).execute();
    return { admitted: true, reason: "reserved", retryAt: null };
  });
}

/** Producer receives a successful current-client observation; never derive bytes from percentage.
 * A single bounded SQL statement keeps the maximum recorded payload progress restart-safe.
 */
export async function recordUpgradeBudgetObservations(db: Db, clientId: string, observedAt: string, configBinding: string): Promise<void> {
  return withVideoUpgradeBudgetLock(db, async trx => {
  const candidate = sql`select max(o.downloaded_bytes) from download_client_observed_jobs o join grabs g on g.id=o.grab_id
    where g.id=video_upgrade_budget_reservations.grab_id and g.download_client_id=${clientId} and o.client_id=${clientId}
    and o.external_id=g.external_client_job_id and o.ownership='mediarr' and o.gone_at is null and o.last_seen_at=${observedAt}
    and o.first_seen_at >= g.grabbed_at
    and o.downloaded_bytes >= 0 and o.downloaded_bytes <= ${Number.MAX_SAFE_INTEGER} and o.downloaded_bytes=cast(o.downloaded_bytes as bigint)`;
  await sql`update video_upgrade_budget_reservations set observed_bytes=(${candidate}),
    observation_at=${observedAt}, observation_binding=${configBinding},updated_at=${observedAt}
    where state='attempt_intent' and grab_id in (select o.grab_id from download_client_observed_jobs o where o.client_id=${clientId}
      and o.last_seen_at=${observedAt} and o.ownership='mediarr' and o.gone_at is null and o.grab_id is not null) and (${candidate}) is not null
      and (observed_bytes is null or (${candidate}) >= observed_bytes)`.execute(trx);
  });
}
/** Only the adapter's typed, proven no-add-effect rejection can return an exact reservation.
 * Transport/unknown outcomes and any positive recorded payload progress always retain it.
 */
export async function releaseRejectedVideoUpgradeBudget(db: Db, grabId: string, candidate: VideoHistoryCandidate): Promise<boolean> {
  return withVideoUpgradeBudgetLock(db, async trx => {
    const row = await trx.selectFrom("video_upgrade_budget_reservations as r").innerJoin("grabs as g", "g.id", "r.grab_id")
      .select(["r.witness", "r.observed_bytes", "r.state", "r.resource_ref", "g.resource_ref as current_ref", "g.status", "g.failure_reason"])
      .where("r.grab_id", "=", grabId).executeTakeFirst();
    if (!row || row.state !== "attempt_intent" || row.status !== "failed" || !row.failure_reason?.startsWith("client_rejected:") ||
        row.resource_ref !== row.current_ref || (row.observed_bytes !== null && Number(row.observed_bytes) > 0)) return false;
    try { if ((JSON.parse(row.witness) as VideoUpgradeAdmission).candidateDigest !== videoCandidateDigest(candidate)) return false; } catch { return false; }
    const at = nowIso(), result = await trx.updateTable("video_upgrade_budget_reservations").set({ state: "released", released_at: at, updated_at: at })
      .where("grab_id", "=", grabId).where("state", "=", "attempt_intent").where("witness", "=", row.witness)
      .where(eb => eb.or([eb("observed_bytes", "is", null), eb("observed_bytes", "=", 0)])).executeTakeFirst();
    return result.numUpdatedRows === 1n;
  });
}
export const upgradeBudgetPolicyRevision = (value: string | undefined) => createHash("sha256").update(value ?? "unconfigured").digest("hex");
