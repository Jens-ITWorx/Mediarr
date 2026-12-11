import { randomUUID } from "node:crypto";
import { recordVideoReleaseClaims } from "./video-release-claims.js";
import { isPostgresDb, nowIso, sql, type Db, type GrabsTable } from "@mediarr/database";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import { isCopiedMove, importOperationsForPlan, parsePlacementIdentity, readBoundedMultipartImportJournal, type ImportPlan } from "@mediarr/storage";
import { videoAssetFingerprint, videoGrabBindingDigest, videoFormatEvidence, videoFormatEvidenceDigest, videoHistoryDigest, type VideoHistoryAsset, type VideoUpgradeAdmission } from "./video-upgrade-admission.js";

interface Owner { kind: "movie" | "series"; parent_id: string; item_id: string; edition_id: string | null; representation_id: string | null; slot_key: string }
interface OldFile { id: string; fileName?: string; pathDigest: string; fingerprint: string; quality: string | null; formatEvidenceDigest: string | null; sizeBytes: number; deviceId: string | null; inode: string | null }
interface Preimage { version: 1; planDigest: string; targetDigest: string; targetFileName?: string; newQuality: string | null; owner: Owner; old: OldFile[]; oldSetComplete: boolean; admission: VideoUpgradeAdmission | null }
export type VideoRetirement = "held" | "suppressed" | "reconciliation_required" | "retired" | "same_target";
interface OwnershipIdentity { kind: "movie" | "series"; parentId: string; itemId: string; editionId: string | null; slotKey: string }
export interface VideoHistoryMapping { targetPath: string; quality: string; replaces: string[]; auditOwnership?: OwnershipIdentity[] }
interface AuditRow { id: string; grab_id: string; plan_id: string; target_key: string; entry_kind: "plan" | "replacement"; kind: "movie" | "series"; parent_id: string; item_id: string; edition_id: string | null; representation_id: string | null; slot_key: string; prepared_at: string; preimage: string; observations: string; state: "prepared" | "completed"; completed_at: string | null; verdict: string; reason: string; private_scope: "adult" | null; completion: string | null }
const json = (value: unknown, limit = 262144): string => { const raw = JSON.stringify(value); if (Buffer.byteLength(raw) > limit) throw new Error("Video history evidence exceeds its bound"); return raw; };
const knownQuality = (value: unknown): string | null => typeof value === "string" && value.length > 0 && value.length <= 80 && value !== "Unknown" ? value : null;
const validTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const normalizedOwner = (owner: Owner): OwnershipIdentity => ({ kind: owner.kind, parentId: owner.parent_id, itemId: owner.item_id, editionId: owner.edition_id, slotKey: owner.slot_key });
const baseName = (value: string) => value.replace(/\\/g, "/").split("/").at(-1) ?? "";
const displayName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 255 &&
  value !== "." && value !== ".." && !/[\\/\u0000-\u001f\u007f-\u009f]/u.test(value);
const ownershipDigest = (targets: { targetDigest: string; owners: OwnershipIdentity[] }[]) => videoHistoryDigest(targets.map(target => [target.targetDigest, target.owners.map(owner => JSON.stringify([owner.kind, owner.parentId, owner.itemId, owner.editionId, owner.slotKey])).sort()]).sort((a, b) => String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0));
function preimageFrom(raw: string, row: AuditRow): Preimage | null {
  try {
    const value = JSON.parse(raw) as Preimage;
    if (value.version !== 1 || !hash(value.planDigest) || !hash(value.targetDigest) || !value.owner || !sameOwner(value.owner, row) || typeof value.oldSetComplete !== "boolean" || !Array.isArray(value.old) || value.old.length > 64 || value.old.some(old => typeof old.id !== "string" || !hash(old.pathDigest) || !hash(old.fingerprint) || !Number.isSafeInteger(old.sizeBytes) || old.sizeBytes < 0 || old.quality !== null && knownQuality(old.quality) === null)) return null;
    return value;
  } catch { return null; }
}

/** Actual ownership graph, never a title/path guess. Compatibility rows do not duplicate real slots. */
async function owners(db: Db, assetId: string): Promise<Owner[]> {
  return (await sql<Owner>`select distinct 'movie' kind,e.movie_identity_id parent_id,e.movie_identity_id item_id,e.id edition_id,r.id representation_id,r.slot_key
    from movie_representation_files rf join movie_representations r on r.id=rf.representation_id join movie_editions e on e.id=r.edition_id where rf.file_asset_id=${assetId}
    union select 'movie',e.movie_identity_id,e.movie_identity_id,e.id,cast(null as text),'default'
    from movie_edition_files ef join movie_editions e on e.id=ef.edition_id where ef.file_asset_id=${assetId} and not exists(select 1 from movie_representations r join movie_representation_files rf on rf.representation_id=r.id where r.edition_id=e.id and rf.file_asset_id=ef.file_asset_id)
    union select 'series',e.series_identity_id,e.identity_id,cast(null as text),r.id,r.slot_key
    from episode_representation_files rf join episode_representations r on r.id=rf.representation_id join episodes e on e.identity_id=r.episode_identity_id where rf.file_asset_id=${assetId}
    union select 'series',e.series_identity_id,e.identity_id,cast(null as text),cast(null as text),'default'
    from episode_file_mappings ef join episodes e on e.identity_id=ef.episode_identity_id where ef.file_asset_id=${assetId} and not exists(select 1 from episode_representations r join episode_representation_files rf on rf.representation_id=r.id where r.episode_identity_id=e.identity_id and rf.file_asset_id=ef.file_asset_id) limit 101`.execute(db)).rows;
}
async function subject(db: Db, grab: Pick<GrabsTable, "resource_ref">): Promise<{ kind: "movie" | "series"; parent: string; item: string } | null> {
  const [kind, id] = (grab.resource_ref ?? "").split(":");
  if (!id) return null;
  if (kind === "movie") return await db.selectFrom("movies").select("identity_id").where("identity_id", "=", id).executeTakeFirst() ? { kind: "movie", parent: id, item: id } : null;
  if (kind === "episode") { const episode = await db.selectFrom("episodes").select("series_identity_id").where("identity_id", "=", id).executeTakeFirst(); return episode ? { kind: "series", parent: episode.series_identity_id, item: id } : null; }
  if (kind === "season" || kind === "seasons" || kind === "series") return await db.selectFrom("series").select("identity_id").where("identity_id", "=", id).executeTakeFirst() ? { kind: "series", parent: id, item: id } : null;
  return null;
}
async function assetAt(db: Db, path: string): Promise<VideoHistoryAsset | undefined> {
  return db.selectFrom("file_assets").select(["id", "path", "size_bytes", "mtime", "device_id", "inode", "quick_hash", "import_quality", "import_revision", "missing_since"]).where("path", "=", path).executeTakeFirst();
}
const sameOwner = (a: Owner, b: Owner) => a.kind === b.kind && a.parent_id === b.parent_id && a.item_id === b.item_id && a.edition_id === b.edition_id && a.slot_key === b.slot_key && a.representation_id === b.representation_id;

/** PG proof stability: parent/asset/FK/mapping/representation/retirement rows remain pinned to commit.
 * Asset FOR UPDATE (not NO KEY UPDATE) also blocks new mapping FK inserts. NOWAIT avoids lock
 * cycles with existing attach writers (mapping insert precedes representation-status update).
 */
async function lockFinalizationProof(trx: Db, plan: ImportPlan, rows: AuditRow[]): Promise<Set<string> | null> {
  if (!isPostgresDb(trx)) return null; // the owning grab UPDATE already holds SQLite's writer fence
  const targetAssets = (await trx.selectFrom("file_assets").select(["id", "path"]).where("path", "in", plan.files.filter(file => file.role === "media").map(file => file.targetPath)).orderBy("id").execute());
  const assetIds = new Set(targetAssets.map(asset => asset.id));
  for (const row of rows) { const value = row.entry_kind === "replacement" ? preimageFrom(row.preimage, row) : null; for (const old of value?.old ?? []) assetIds.add(old.id); }
  const sorted = (values: string[]) => [...new Set(values)].sort();
  const movies = sorted(rows.filter(row => row.kind === "movie").map(row => row.parent_id)), series = sorted(rows.filter(row => row.kind === "series").map(row => row.parent_id));
  if (movies.length) await trx.selectFrom("movies").select("identity_id").where("identity_id", "in", movies).orderBy("identity_id").forUpdate().noWait().execute();
  if (series.length) await trx.selectFrom("series").select("identity_id").where("identity_id", "in", series).orderBy("identity_id").forUpdate().noWait().execute();
  const ids = sorted([...assetIds]);
  for (let index = 0; index < ids.length; index += 256) {
    const batch = ids.slice(index, index + 256);
    await trx.selectFrom("file_assets").select("id").where("id", "in", batch).orderBy("id").forUpdate().noWait().execute();
    await trx.selectFrom("file_custom_format_overrides").select("file_asset_id").where("file_asset_id", "in", batch).orderBy("file_asset_id").forUpdate().noWait().execute();
    await trx.selectFrom("movie_edition_files").select(["edition_id", "file_asset_id"]).where("file_asset_id", "in", batch).orderBy("edition_id").orderBy("file_asset_id").forUpdate().noWait().execute();
    const movieReps = await trx.selectFrom("movie_representation_files").select(["representation_id", "file_asset_id"]).where("file_asset_id", "in", batch).orderBy("representation_id").orderBy("file_asset_id").forUpdate().noWait().execute();
    const episodes = await trx.selectFrom("episode_file_mappings").select(["episode_identity_id", "file_asset_id"]).where("file_asset_id", "in", batch).orderBy("episode_identity_id").orderBy("file_asset_id").forUpdate().noWait().execute();
    const episodeReps = await trx.selectFrom("episode_representation_files").select(["representation_id", "file_asset_id"]).where("file_asset_id", "in", batch).orderBy("representation_id").orderBy("file_asset_id").forUpdate().noWait().execute();
    if (movieReps.length) await trx.selectFrom("movie_representations").select("id").where("id", "in", sorted(movieReps.map(row => row.representation_id))).orderBy("id").forUpdate().noWait().execute();
    if (episodeReps.length) await trx.selectFrom("episode_representations").select("id").where("id", "in", sorted(episodeReps.map(row => row.representation_id))).orderBy("id").forUpdate().noWait().execute();
    if (episodes.length) await trx.selectFrom("episodes").select("identity_id").where("identity_id", "in", sorted(episodes.map(row => row.episode_identity_id))).orderBy("identity_id").forUpdate().noWait().execute();
    // Pin any extra ownership discovered after acquiring the file FK fences; then reread below.
    for (const id of batch) for (const owner of await owners(trx, id)) {
      if (owner.kind === "movie") {
        await trx.selectFrom("movies").select("identity_id").where("identity_id", "=", owner.parent_id).forUpdate().noWait().execute();
        if (owner.edition_id) await trx.selectFrom("movie_editions").select("id").where("id", "=", owner.edition_id).forUpdate().noWait().execute();
      } else {
        await trx.selectFrom("series").select("identity_id").where("identity_id", "=", owner.parent_id).forUpdate().noWait().execute();
        await trx.selectFrom("episodes").select("identity_id").where("identity_id", "=", owner.item_id).forUpdate().noWait().execute();
      }
    }
    const files = await trx.selectFrom("file_assets").select("path").where("id", "in", batch).execute();
    if (files.length) await trx.selectFrom("recycle_items as item").innerJoin("recycle_intents as intent", "intent.id", "item.id").select("item.id").where("item.original_path", "in", files.map(file => file.path)).orderBy("item.id").forUpdate().noWait().execute();
  }
  await trx.selectFrom("import_plans").select("id").where("id", "=", plan.id).forUpdate().noWait().execute();
  await trx.selectFrom("file_operations").select("id").where("plan_id", "=", plan.id).orderBy("step_index").forUpdate().noWait().execute();
  return assetIds;
}

/** Called INSIDE ImportExecutor.createPlan(onMaterialized): no new IO and no plan without preimage. */
export async function prepareVideoUpgradeHistory(trx: Db, grab: GrabsTable, plan: ImportPlan, mappings: VideoHistoryMapping[], assertActive?: (db?: Db) => Promise<void>): Promise<void> {
  if (!trx.isTransaction) throw new Error("Video history preparation requires the plan transaction");
  const scope = await subject(trx, grab); if (!scope) return;
  await assertActive?.(trx);
  const markerKey = videoHistoryDigest(["plan", grab.id, plan.id]), planDigest = videoHistoryDigest(plan), preparedAt = nowIso();
  const privateAtCapture = !!await trx.selectFrom("privacy_correlations").select("correlation_id").where("correlation_id", "=", grab.correlation_id).executeTakeFirst();
  await trx.insertInto("video_upgrade_admissions").values({ grab_id: grab.id, record_kind: "admission", sequence_value: null, resource_ref: grab.resource_ref!, correlation_id: grab.correlation_id, slot_key: grab.representation_slot_key, captured_at: preparedAt, witness: null }).onConflict(conflict => conflict.column("grab_id").doNothing()).execute();
  const retirementKeys = [...new Set(mappings.flatMap(mapping => mapping.replaces.map(oldPath => videoHistoryDigest(oldPath))))].sort();
  const expectedOwnership = mappings.every(mapping => mapping.auditOwnership?.length) ? ownershipDigest(mappings.map(mapping => ({ targetDigest: videoHistoryDigest(mapping.targetPath), owners: mapping.auditOwnership! }))) : null;
  const marker = { version: 1, planDigest, resourceRef: grab.resource_ref, expectedOwnership, targetSetDigest: videoHistoryDigest(plan.files.filter(file => file.role === "media").map(file => videoHistoryDigest(file.targetPath)).sort()), retirementCount: retirementKeys.length, retirementSetDigest: videoHistoryDigest(retirementKeys) };
  await trx.insertInto("video_upgrade_history").values({ id: randomUUID(), grab_id: grab.id, plan_id: plan.id, target_key: markerKey, entry_kind: "plan", kind: scope.kind, parent_id: scope.parent, item_id: scope.item, edition_id: null, representation_id: null, slot_key: grab.representation_slot_key ?? "default", prepared_at: preparedAt, completed_at: null, commit_sequence: null, state: "prepared", verdict: "replacement_unconfirmed", reason: "classification_unknown", private_scope: privateAtCapture ? "adult" : null, preimage: json(marker), observations: "{}", completion: null }).execute();
  const admitted = await trx.selectFrom("video_upgrade_admissions").select("witness").where("grab_id", "=", grab.id).executeTakeFirst();
  let admission: VideoUpgradeAdmission | null = null;
  try { if (admitted?.witness && Buffer.byteLength(admitted.witness) <= 65536) admission = JSON.parse(admitted.witness) as VideoUpgradeAdmission; } catch { /* Classification only. */ }
  for (const mapping of mappings) {
    const grouped = new Map<string, { owner: Owner; old: OldFile[]; complete: boolean; private: boolean }>();
    for (const oldPath of [...new Set(mapping.replaces)]) {
      const asset = await assetAt(trx, oldPath); if (!asset || asset.missing_since !== null) continue;
      const evidence = await videoFormatEvidence(trx, [asset.id]);
      const privateFile = !!await trx.selectFrom("adult_scenes").select("file_asset_id").where("file_asset_id", "=", asset.id).executeTakeFirst();
      const assetOwners = await owners(trx, asset.id); if (assetOwners.length > 100) continue;
      for (const owner of assetOwners) {
        if (owner.kind !== scope.kind || owner.parent_id !== scope.parent || (grab.resource_ref?.startsWith("episode:") && owner.item_id !== scope.item) || (grab.representation_slot_key !== null && owner.slot_key !== grab.representation_slot_key)) continue;
        const key = videoHistoryDigest(owner), group = grouped.get(key) ?? { owner, old: [], complete: true, private: privateAtCapture || privateFile };
        if (group.old.length < 64) group.old.push({ id: asset.id, fileName: baseName(oldPath), pathDigest: videoHistoryDigest(oldPath), fingerprint: videoAssetFingerprint(asset), quality: knownQuality(asset.import_quality), formatEvidenceDigest: videoFormatEvidenceDigest(evidence.get(asset.id)), sizeBytes: Number(asset.size_bytes), deviceId: asset.device_id, inode: asset.inode });
        else group.complete = false;
        group.private ||= privateFile;
        grouped.set(key, group);
      }
    }
    for (const { owner, old, complete, private: privateGroup } of grouped.values()) {
      const targetDigest = videoHistoryDigest(mapping.targetPath), targetKey = videoHistoryDigest([targetDigest, owner]);
      const preimage: Preimage = { version: 1, planDigest, targetDigest, targetFileName: baseName(mapping.targetPath), owner, old, oldSetComplete: complete, newQuality: knownQuality(mapping.quality), admission };
      // A malformed/oversized classification witness may not block materialization.
      let encoded: string;
      try { encoded = json(preimage); } catch { encoded = json({ ...preimage, admission: null, old: old.map(file => ({ ...file, quality: null })) }); }
      await trx.insertInto("video_upgrade_history").values({ id: randomUUID(), grab_id: grab.id, plan_id: plan.id, target_key: targetKey, entry_kind: "replacement", kind: owner.kind, parent_id: owner.parent_id, item_id: owner.item_id, edition_id: owner.edition_id, representation_id: owner.representation_id, slot_key: owner.slot_key, prepared_at: preparedAt, completed_at: null, commit_sequence: null, state: "prepared", verdict: "replacement_unconfirmed", reason: "classification_unknown", private_scope: privateGroup ? "adult" : null, preimage: encoded, observations: "{}", completion: null }).execute();
    }
  }
  await assertActive?.(trx);
}

/** Persist the existing branch's actual outcome, after its effect/missing handling, never instead. */
export async function observeVideoRetirement(db: Db, grabId: string, planId: string, oldPath: string, outcome: VideoRetirement, assertActive?: (db?: Db) => Promise<void>): Promise<void> {
  try {
    await db.transaction().execute(async trx => {
      await assertActive?.(trx);
      let query = trx.selectFrom("video_upgrade_history").select(["id", "entry_kind", "preimage", "observations"]).where("grab_id", "=", grabId).where("plan_id", "=", planId).where("state", "=", "prepared").where("entry_kind", "=", "plan");
      if (isPostgresDb(trx)) query = query.forUpdate();
      const rows = await query.execute();
      for (const row of rows) {
        const observations = JSON.parse(row.observations) as Record<string, VideoRetirement>;
        const key = videoHistoryDigest(oldPath); if (observations[key] === undefined) observations[key] = outcome;
        await trx.updateTable("video_upgrade_history").set({ observations: json(observations, 65536) }).where("id", "=", row.id).where("state", "=", "prepared").execute();
      }
      await assertActive?.(trx);
    });
  } catch { /* Missing observations hold retry at review; never repeat an IO effect to create history. */ }
}

/** Bounded exact completed operations. This is JOURNAL-RECORDED evidence, not fresh/full hashing. */
async function completedJournal(db: Db, plan: ImportPlan): Promise<string | null> {
  try {
    const proof = await readBoundedMultipartImportJournal(db, plan.id, { targetCount: plan.files.length, budget: { remainingBytes: 1_048_576 } });
    if (proof.journal.status !== "completed" || !validTime(proof.journal.completed_at) || proof.journal.plan !== JSON.stringify(plan)) return null;
    const expected = importOperationsForPlan(plan); if (proof.steps.length !== expected.length) return null;
    for (const [index, step] of proof.steps.entries()) {
      const original = expected[index]!;
      if (step.step_index !== index || step.plan_id !== plan.id || step.state !== "done" || step.attempt < 1 || step.kind !== original.kind || step.source_path !== original.source_path || step.target_path !== original.target_path || !validTime(step.finished_at) || !validTime(step.started_at)) return null;
      const actual = JSON.parse(step.expected) as Record<string, unknown>, wanted = JSON.parse(original.expected) as Record<string, unknown>;
      if (!actual || Array.isArray(actual) || Object.keys(wanted).some(key => videoHistoryDigest(actual[key]) !== videoHistoryDigest(wanted[key])) || Object.keys(actual).some(key => !(key in wanted) && key !== "targetReceipt" && key !== "copiedSourceRetirement" && key !== "placementIdentity")) return null;
      if (actual.placementIdentity !== undefined) {
        const placement = parsePlacementIdentity(actual.placementIdentity);
        const file = plan.files.find(file => file.targetPath === step.target_path);
        if (!placement || !file || !["hardlink", "reflink", "place"].includes(step.kind) || placement.sizeBytes !== file.sizeBytes || placement.deviceId !== file.targetDevice) return null;
        const retainsSourceIdentity = file.strategy === "hardlink" || (file.strategy === "move" && !isCopiedMove(file));
        if ((placement.deviceId === file.sourceDevice && placement.inode === file.sourceInode) !== retainsSourceIdentity) return null;
        if (actual.targetReceipt !== undefined) {
          const receipt = actual.targetReceipt;
          if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return null;
          const target = receipt as Record<string, unknown>;
          if (placement.deviceId !== target.deviceId || placement.inode !== target.inode || placement.sizeBytes !== target.sizeBytes) return null;
        }
      }
    }
    return proof.journal.completed_at;
  } catch { return null; }
}

function classification(preimage: Preimage, grab: GrabsTable, old: OldFile[]): { positive: boolean; reason: string } {
  const witness = preimage.admission;
  if (!witness || witness.version !== 1 || witness.resourceRef !== grab.resource_ref || witness.slotKey !== preimage.owner.slot_key || witness.representationId !== preimage.owner.representation_id || !hash(witness.candidateDigest) || witness.grabBindingDigest !== videoGrabBindingDigest(grab) || !hash(witness.policyDigest) || witness.upgradesAllowed !== true || !Number.isFinite(witness.oldRank) || witness.oldRank === null || witness.oldRank < 0 || !Number.isFinite(witness.newRank) || witness.newRank < witness.oldRank || !Number.isFinite(witness.newScore) || !Number.isFinite(witness.cutoffRank) || witness.cutoffRank < 0 || !Array.isArray(witness.baseline) || witness.baseline.length > 64 || witness.baseline.some(file => !file || typeof file.id !== "string" || !hash(file.fingerprint) || file.formatEvidenceDigest !== null && !hash(file.formatEvidenceDigest)) || !preimage.oldSetComplete) return { positive: false, reason: "admission_unknown" };
  if (preimage.newQuality !== witness.newQuality || !preimage.newQuality || !old.length || old.some(file => file.quality !== witness.oldQuality || !file.quality || !witness.baseline.some(baseline => baseline.id === file.id && baseline.fingerprint === file.fingerprint && baseline.formatEvidenceDigest === file.formatEvidenceDigest))) return { positive: false, reason: "classification_unknown" };
  const positive = witness.reason === "quality_upgrade" ? witness.newRank > witness.oldRank
    : witness.reason === "format_score_upgrade" ? witness.oldScore !== null && Number.isFinite(witness.oldScore) && witness.newScore > witness.oldScore && witness.revisionSafe === true
    : witness.reason === "revision_upgrade" ? witness.revisionSafe === true && witness.strictRevisionUpgrade === true : false;
  return { positive, reason: positive ? witness.reason : "classification_unknown" };
}

/** Final metadata only: no placement, reattach, recycle, directory creation, providers or enqueue. */
export async function finalizeVideoUpgradeHistory(db: Db, grabId: string, plan: ImportPlan, options: { assertActive?: (db?: Db) => Promise<void>; liveCompleted?: boolean; importedPaths?: string[]; replacedPaths?: string[] } = {}): Promise<{ completed: boolean; events: DomainEvent[] }> {
  return db.transaction().execute(async trx => {
    // SQLite writer fence + JobEngine assertion; PG assertions lock the exact generation/cancel rows.
    await trx.updateTable("grabs").set({ status: sql.ref("status") }).where("id", "=", grabId).execute();
    await options.assertActive?.(trx);
    let grabQuery = trx.selectFrom("grabs").selectAll().where("id", "=", grabId);
    if (isPostgresDb(trx)) grabQuery = grabQuery.forUpdate();
    const grab = await grabQuery.executeTakeFirst();
    if (!grab || grab.status === "abandoned" || grab.import_plan_id !== plan.id) return { completed: false, events: [] };
    let rowsQuery = trx.selectFrom("video_upgrade_history").selectAll().where("grab_id", "=", grabId).where("plan_id", "=", plan.id).orderBy("id");
    if (isPostgresDb(trx)) rowsQuery = rowsQuery.forUpdate();
    const rows = await rowsQuery.execute() as AuditRow[], marker = rows.find(row => row.entry_kind === "plan");
    if (!marker) return { completed: false, events: [] };
    if (marker.state === "completed") return { completed: grab.status === "imported", events: [] };
    const lockedAssets = await lockFinalizationProof(trx, plan, rows);
    let markerFacts: { planDigest?: unknown; expectedOwnership?: unknown; targetSetDigest?: unknown; retirementCount?: unknown; retirementSetDigest?: unknown }; try { markerFacts = JSON.parse(marker.preimage); } catch { return { completed: false, events: [] }; }
    if (markerFacts.planDigest !== videoHistoryDigest(plan)) return { completed: false, events: [] };
    const recordedAt = await completedJournal(trx, plan), journal = await trx.selectFrom("import_plans").select(["status", "completed_at", "plan"]).where("id", "=", plan.id).executeTakeFirst();
    // Oversized proof affects classification, not a still-running canonical import's success.
    if (!recordedAt && !(options.liveCompleted && journal?.status === "completed" && journal.plan === JSON.stringify(plan) && validTime(journal.completed_at))) return { completed: false, events: [] };
    const at = recordedAt ?? journal!.completed_at!;
    const actualOwnership: { targetDigest: string; owners: OwnershipIdentity[] }[] = [];
    for (const file of plan.files.filter(file => file.role === "media")) {
      const target = await assetAt(trx, file.targetPath);
      // Generic reconciliation records stat identity and may leave quick_hash absent. Absence is
      // not contradictory content evidence; a known conflicting recorded hash still fails closed.
      const recordedHashConflict = target?.quick_hash != null && file.sourceQuickHash != null && target.quick_hash !== file.sourceQuickHash;
      if (!target || lockedAssets && !lockedAssets.has(target.id) || target.missing_since !== null || Number(target.size_bytes) !== Number(file.sizeBytes) || recordedHashConflict) return { completed: false, events: [] };
      const actual = await owners(trx, target.id); if (!actual.length || actual.length > 100) return { completed: false, events: [] };
      actualOwnership.push({ targetDigest: videoHistoryDigest(file.targetPath), owners: actual.map(normalizedOwner) });
    }
    if (markerFacts.targetSetDigest !== videoHistoryDigest(actualOwnership.map(value => value.targetDigest).sort())) return { completed: false, events: [] };
    const ownershipProven = hash(markerFacts.expectedOwnership) && ownershipDigest(actualOwnership) === markerFacts.expectedOwnership;
    if (hash(markerFacts.expectedOwnership) && !ownershipProven) return { completed: false, events: [] };
    if (!ownershipProven && !options.liveCompleted) return { completed: false, events: [] };
    const processedRetirements = new Set<string>(), observedRetirements: Record<string, VideoRetirement> = Object.create(null);
    try { const observed = JSON.parse(marker.observations) as Record<string, unknown>; for (const [key, value] of Object.entries(observed)) if (hash(key) && ["held", "suppressed", "reconciliation_required", "retired", "same_target"].includes(String(value))) { processedRetirements.add(key); observedRetirements[key] = value as VideoRetirement; } } catch { /* Exact retired-file proof below may still complete the set. */ }
    const updates: { id: string; verdict: "upgraded" | "replacement_unconfirmed" | "old_retained"; reason: string; private_scope: "adult" | null; completion: string }[] = [];
    for (const row of rows.filter(row => row.entry_kind === "replacement")) {
      let preimage: Preimage | null = null, observations: Record<string, VideoRetirement> = {};
      preimage = preimageFrom(row.preimage, row);
      if (preimage) for (const old of preimage.old) if (observedRetirements[old.pathDigest]) observations[old.id] = observedRetirements[old.pathDigest]!;
      try { const value: unknown = JSON.parse(row.observations); if (value && typeof value === "object" && !Array.isArray(value)) observations = { ...value as Record<string, VideoRetirement>, ...observations }; } catch { /* Malformed audit classification still completes unconfirmed. */ }
      let reason = "classification_unknown", verdict: "upgraded" | "replacement_unconfirmed" | "old_retained" = "replacement_unconfirmed", target: VideoHistoryAsset | undefined, oldPrivate = false;
      const dispositions = new Map<string, "recycled" | "retained" | "unknown">();
      if (preimage?.version === 1 && Array.isArray(preimage.old) && preimage.planDigest === videoHistoryDigest(plan)) {
        const planned = plan.files.find(file => videoHistoryDigest(file.targetPath) === preimage!.targetDigest); target = planned ? await assetAt(trx, planned.targetPath) : undefined;
        let retired = !!preimage.old.length, retained = false, baselineStable = true;
        const currentFormats = await videoFormatEvidence(trx, preimage.old.map(old => old.id));
        if (preimage.old.length) oldPrivate = !!await trx.selectFrom("adult_scenes").select("file_asset_id").where("file_asset_id", "in", preimage.old.map(old => old.id)).executeTakeFirst();
        for (const old of preimage.old) {
          const current = await trx.selectFrom("file_assets").selectAll().where("id", "=", old.id).executeTakeFirst();
          const completedRetirement = current && current.missing_since !== null && videoAssetFingerprint(current) === old.fingerprint;
          if (videoFormatEvidenceDigest(currentFormats.get(old.id)) !== old.formatEvidenceDigest) baselineStable = false;
          const receipts = current ? (await sql<{ expected: string }>`select ri.expected from recycle_items item join recycle_intents ri on ri.id=item.id and ri.recycle_path=item.recycle_path and ri.original_path=item.original_path where item.original_path=${current.path} and item.deleted_at>=${row.prepared_at} and item.size_bytes=${old.sizeBytes} and item.reason=${`replaced by upgrade: ${grab.release_title}`} and ri.state='completed' and item.restored_at is null and length(ri.expected)<=64000 limit 2`.execute(trx)).rows : [];
          let recycled = false;
          if (receipts.length === 1 && old.deviceId !== null && old.inode !== null) { try { const source = (JSON.parse(receipts[0]!.expected) as { source?: { deviceId?: unknown; inode?: unknown; sizeBytes?: unknown; type?: unknown } }).source; recycled = source?.deviceId === old.deviceId && source.inode === old.inode && source.sizeBytes === old.sizeBytes && source.type === "file"; } catch { /* Unknown retirement receipt cannot prove replacement. */ } }
          if (!(completedRetirement && recycled)) retired = false;
          else processedRetirements.add(old.pathDigest);
          dispositions.set(old.id, completedRetirement && recycled ? "recycled" : current?.missing_since === null && videoAssetFingerprint(current) === old.fingerprint ? "retained" : "unknown");
          if (current?.missing_since === null && ["held", "suppressed", "reconciliation_required"].includes(observations[old.id] ?? "")) retained = true;
          // On retry, no record and no actual retirement is unfinished core handling: do not repeat it.
          if (!options.liveCompleted && observations[old.id] === undefined && !(completedRetirement && recycled)) return { completed: false, events: [] };
        }
        const ownership = target && (await owners(trx, target.id)).some(owner => sameOwner(owner, preimage!.owner));
        const comparison = classification(preimage, grab, preimage.old);
        if (!retired && retained) { reason = "old_retained"; verdict = "old_retained"; }
        else if (!retired) reason = "classification_unknown";
        else if (!ownership) reason = "ownership_unknown";
        else if (recordedAt && ownershipProven && baselineStable && comparison.positive && target?.import_quality === preimage.newQuality) { reason = comparison.reason; verdict = "upgraded"; }
        else reason = comparison.positive ? "classification_unknown" : comparison.reason;
      }
      const beforeQuality = preimage?.old.length === 1 ? preimage.old[0]!.quality : preimage?.old.every(old => old.quality === preimage!.old[0]?.quality) ? preimage.old[0]?.quality ?? null : null, afterQuality = knownQuality(target?.import_quality);
      const boundAdmission = preimage?.admission && preimage.admission.grabBindingDigest === videoGrabBindingDigest(grab) && hash(preimage.admission.candidateDigest) && hash(preimage.admission.policyDigest) ? preimage.admission : null;
      const oldScore = typeof boundAdmission?.oldScore === "number" && Number.isFinite(boundAdmission.oldScore) ? boundAdmission.oldScore : null, newScore = typeof boundAdmission?.newScore === "number" && Number.isFinite(boundAdmission.newScore) ? boundAdmission.newScore : null;
      const planned = preimage ? plan.files.find(file => videoHistoryDigest(file.targetPath) === preimage!.targetDigest) : undefined;
      const replacement = preimage?.oldSetComplete && preimage.old.length > 0 && target && planned && preimage.targetFileName === baseName(planned.targetPath) && displayName(baseName(planned.targetPath)) &&
        preimage.old.every(old => displayName(old.fileName) && old.id !== target.id) && new Set(preimage.old.map(old => old.id)).size === preimage.old.length ? {
        status: "recorded" as const, oldFiles: preimage.old.map(old => ({ assetId: old.id, fileName: old.fileName!, quality: old.quality,
          disposition: dispositions.get(old.id) ?? "unknown" })),
        newFile: { assetId: target.id, fileName: baseName(planned.targetPath), quality: afterQuality },
      } : { status: "unknown" as const };
      const completion = { version: 1, verification: "journal-recorded", newAssetId: target?.id ?? null, replacement, outcome: verdict, reason, policyDigest: boundAdmission?.policyDigest ?? null, before: { quality: beforeQuality, qualitySource: beforeQuality === null ? "unknown" : "recorded-import", formatScore: oldScore, formatScoreSource: oldScore === null ? "unknown" : "canonical-admission" }, after: { quality: afterQuality, qualitySource: afterQuality === null ? "unknown" : "recorded-import", formatScore: newScore, formatScoreSource: newScore === null ? "unknown" : "canonical-admission" } };
      const targetPrivate = target ? !!await trx.selectFrom("adult_scenes").select("file_asset_id").where("file_asset_id", "=", target.id).executeTakeFirst() : false;
      updates.push({ id: row.id, verdict, reason, private_scope: row.private_scope === "adult" || targetPrivate || oldPrivate ? "adult" : null, completion: json(completion, 65536) });
    }
    if (!options.liveCompleted && (processedRetirements.size !== markerFacts.retirementCount || videoHistoryDigest([...processedRetirements].sort()) !== markerFacts.retirementSetDigest)) return { completed: false, events: [] };
    // Short global commit ordering only AFTER proof reads. No scheduler/lease or IO under this lock.
    const fenced = await trx.updateTable("video_upgrade_admissions").set({ sequence_value: sql.ref("sequence_value") }).where("grab_id", "=", "@video-history-sequence").where("record_kind", "=", "sequence").executeTakeFirst();
    if (Number(fenced.numUpdatedRows) !== 1) throw new Error("Video history commit sequence is unavailable");
    const counter = await trx.selectFrom("video_upgrade_admissions").select("sequence_value").where("grab_id", "=", "@video-history-sequence").where("record_kind", "=", "sequence").executeTakeFirstOrThrow();
    const sequence = Number(counter.sequence_value ?? "") + 1;
    if (!/^\d+$/.test(counter.sequence_value ?? "") || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Video history commit sequence is invalid");
    await trx.updateTable("video_upgrade_admissions").set({ sequence_value: String(sequence), captured_at: nowIso() }).where("grab_id", "=", "@video-history-sequence").where("record_kind", "=", "sequence").execute();
    for (const update of updates) await trx.updateTable("video_upgrade_history").set({ state: "completed", completed_at: at, commit_sequence: sequence, verdict: update.verdict, reason: update.reason, private_scope: update.private_scope, completion: update.completion }).where("id", "=", update.id).where("state", "=", "prepared").execute();
    await trx.updateTable("video_upgrade_history").set({ state: "completed", completed_at: at, commit_sequence: sequence, completion: json({ version: 1, verification: "journal-recorded" }) }).where("id", "=", marker.id).where("state", "=", "prepared").execute();
    await trx.updateTable("grabs").set({ status: "imported", failure_reason: null }).where("id", "=", grabId).where("status", "<>", "abandoned").execute();
    await recordVideoReleaseClaims(trx, grabId, plan.id, options.importedPaths ?? plan.files.filter(file => file.role === "media").map(file => file.targetPath));
    await options.assertActive?.(trx);
    const event = await new EventLog(trx).append("import.completed", { correlationId: grab.correlation_id, ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}), payload: { planId: plan.id, files: options.importedPaths ?? plan.files.filter(file => file.role === "media").map(file => file.targetPath), replaced: options.replacedPaths ?? [] } });
    await options.assertActive?.(trx);
    return { completed: true, events: [event] };
  });
}

/** Only exact completed persisted plans take this branch; never retries any filesystem operation. */
export async function resumeVideoUpgradeFinalization(db: Db, grabId: string, assertActive?: (db?: Db) => Promise<void>): Promise<{ handled: boolean; completed: boolean; planId: string | null; events: DomainEvent[] }> {
  const grab = await db.selectFrom("grabs").select(["import_plan_id", "resource_ref"]).where("id", "=", grabId).executeTakeFirst();
  if (!grab?.import_plan_id || !/^(movie|episode|season|seasons|series):/.test(grab.resource_ref ?? "")) return { handled: false, completed: false, planId: null, events: [] };
  const marker = await db.selectFrom("video_upgrade_history").select("id").where("grab_id", "=", grabId).where("plan_id", "=", grab.import_plan_id).where("entry_kind", "=", "plan").executeTakeFirst();
  if (!marker) return { handled: false, completed: false, planId: null, events: [] };
  const journal = await db.selectFrom("import_plans").select(["status", "plan"]).where("id", "=", grab.import_plan_id).executeTakeFirst();
  if (journal?.status !== "completed") return { handled: false, completed: false, planId: null, events: [] };
  if (Buffer.byteLength(journal.plan) > 1_048_576) return { handled: true, completed: false, planId: grab.import_plan_id, events: [] };
  let plan: ImportPlan; try { plan = JSON.parse(journal.plan) as ImportPlan; } catch { return { handled: true, completed: false, planId: grab.import_plan_id, events: [] }; }
  if (plan.id !== grab.import_plan_id || !Array.isArray(plan.files) || !plan.files.length || plan.files.length > 4099) return { handled: true, completed: false, planId: grab.import_plan_id, events: [] };
  const result = await finalizeVideoUpgradeHistory(db, grabId, plan, assertActive ? { assertActive } : {});
  return { handled: true, completed: result.completed, planId: plan.id, events: result.events };
}
