import { createHash } from "node:crypto";
import { sql, nowIso, type Db, type GrabsTable } from "@mediarr/database";
import { qualityRank, releaseRevision, isRevisionNonRegression, isStrictRevisionUpgrade, type DecisionTarget, type DecisionPolicy, type CandidateEvaluation } from "@mediarr/release-engine";

export const videoHistoryDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export interface VideoHistoryAsset {
  id: string; path: string; size_bytes: number; mtime: string | null; device_id: string | null; inode: string | null; quick_hash: string | null;
  import_quality: string | null; import_revision: string | null; missing_since: string | null;
}
export function videoAssetFingerprint(asset: VideoHistoryAsset): string {
  return videoHistoryDigest([asset.id, asset.path, Number(asset.size_bytes), asset.mtime, asset.device_id, asset.inode, asset.quick_hash, asset.import_quality, asset.import_revision]);
}
export interface VideoUpgradeAdmission {
  version: 1; resourceRef: string; slotKey: string; representationId: string | null; capturedAt: string; policyDigest: string; profileId: string;
  candidateDigest: string; targetDigest: string; grabBindingDigest: string | null; oldQuality: string | null; newQuality: string; oldScore: number | null; newScore: number;
  oldRank: number | null; newRank: number; cutoffRank: number; upgradesAllowed: boolean;
  revisionSafe: boolean; strictRevisionUpgrade: boolean;
  reason: "quality_upgrade" | "format_score_upgrade" | "revision_upgrade" | "classification_unknown";
  baseline: { id: string; fingerprint: string; formatEvidenceDigest: string | null }[];
}
const assetColumns = sql`f.id,f.path,f.size_bytes,f.mtime,f.device_id,f.inode,f.quick_hash,f.import_quality,f.import_revision,f.missing_since`;
export async function videoSubjectAssets(db: Db, resourceRef: string, slotKey: string | null, representationId: string | null = null): Promise<VideoHistoryAsset[]> {
  const [kind, id] = resourceRef.split(":");
  if (!id || (kind !== "movie" && kind !== "episode")) return [];
  const files = kind === "movie"
    ? representationId ? sql`select rf.file_asset_id from movie_representations r join movie_editions e on e.id=r.edition_id join movie_representation_files rf on rf.representation_id=r.id where e.movie_identity_id=${id} and r.id=${representationId} and r.slot_key=${slotKey}`
      : slotKey ? sql`select cast(null as text) file_asset_id where false`
      : sql`select mf.file_asset_id from movie_editions e join movie_edition_files mf on mf.edition_id=e.id where e.movie_identity_id=${id} and e.is_default=1 and (select count(*) from movie_editions exact_default where exact_default.movie_identity_id=${id} and exact_default.is_default=1)=1`
    : representationId ? sql`select rf.file_asset_id from episode_representations r join episode_representation_files rf on rf.representation_id=r.id where r.episode_identity_id=${id} and r.id=${representationId} and r.slot_key=${slotKey}`
      : slotKey ? sql`select cast(null as text) file_asset_id where false`
      : sql`select ef.file_asset_id from episode_file_mappings ef where ef.episode_identity_id=${id}`;
  return (await sql<VideoHistoryAsset>`select ${assetColumns} from file_assets f where f.id in (${files}) and f.missing_since is null order by f.id limit 65`.execute(db)).rows;
}
interface FormatEvidence { file_asset_id: string; format_ids: string; device_id: string; inode: string; size_bytes: number; quick_hash: string }
export async function videoFormatEvidence(db: Db, ids: string[]): Promise<Map<string, FormatEvidence>> {
  if (!ids.length) return new Map();
  const rows = await sql<FormatEvidence>`select file_asset_id,format_ids,device_id,inode,size_bytes,quick_hash from file_custom_format_overrides where active=1 and file_asset_id in (${sql.join(ids)}) limit 4097`.execute(db);
  if (rows.rows.length > 4096) return new Map();
  return new Map(rows.rows.map(row => [row.file_asset_id, row]));
}
export const videoFormatEvidenceDigest = (value: FormatEvidence | undefined): string | null => value ? videoHistoryDigest(value) : null;

/** Additional evidence only. Failure/absence NEVER changes the existing boolean admission result. */
export async function captureVideoUpgradeAdmission(db: Db, target: DecisionTarget, policy: DecisionPolicy, candidate: CandidateEvaluation, slotKey: string | null, representationId: string | null): Promise<VideoUpgradeAdmission | null> {
  try {
    if (!/^(movie|episode):[0-9a-f-]{36}$/i.test(target.resourceRef) || !candidate.accepted || candidate.pending || candidate.rejections.length || !Number.isFinite(candidate.formatScore) || policy.profileId.length > 200) return null;
    const assets = await videoSubjectAssets(db, target.resourceRef, slotKey, representationId);
    if (assets.length > 64 || assets.some(asset => !Number.isSafeInteger(Number(asset.size_bytes)) || Number(asset.size_bytes) < 0)) return null;
    const rank = (asset: VideoHistoryAsset) => asset.import_quality ? qualityRank(asset.import_quality as Parameters<typeof qualityRank>[0], policy.qualityGroups) : -1;
    const best = [...assets].sort((a, b) => rank(b) - rank(a) || a.path.localeCompare(b.path))[0];
    const oldQuality = best?.import_quality && best.import_quality !== "Unknown" ? best.import_quality : null;
    // A concurrent baseline change may not be attached to an earlier evaluator result.
    if ((target.currentQuality ?? null) !== (oldQuality === "Unknown" ? null : oldQuality)) return null;
    const overrides = await videoFormatEvidence(db, assets.map(asset => asset.id)), override = best ? overrides.get(best.id) : undefined;
    let oldScore: number | null = null;
    if (best && override && override.device_id === best.device_id && override.inode === best.inode && override.quick_hash === best.quick_hash && Number(override.size_bytes) === Number(best.size_bytes) && override.format_ids.length <= 32000) {
      const ids: unknown = JSON.parse(override.format_ids);
      if (Array.isArray(ids) && ids.length <= 1000 && ids.every(id => typeof id === "string")) {
        const domain = target.domain === "movie" ? "movie" : "series", applicable = new Set(policy.formats.filter(format => format.mediaDomains == null || format.mediaDomains.includes(domain)).map(format => format.id));
        const sum = (ids as string[]).reduce((value, id) => value + (applicable.has(id) ? policy.formatScores[id] ?? 0 : 0), 0);
        if (Number.isFinite(sum) && sum === target.currentFormatScore) oldScore = sum;
      }
    }
    if (target.currentFormatScore !== undefined && oldScore !== target.currentFormatScore) return null;
    const oldRank = oldQuality ? qualityRank(oldQuality as Parameters<typeof qualityRank>[0], policy.qualityGroups) : null, newRank = qualityRank(candidate.quality, policy.qualityGroups), cutoffRank = qualityRank(policy.cutoff, policy.qualityGroups);
    const revision = releaseRevision(candidate.parsed), revisions = target.currentRevisions;
    const revisionSafe = !!revisions?.length && revisions.every(old => old !== null && isRevisionNonRegression(revision, old));
    let reason: VideoUpgradeAdmission["reason"] = "classification_unknown";
    if (policy.upgradesAllowed && oldRank !== null && oldRank >= 0 && newRank >= oldRank && cutoffRank >= 0) {
      if (newRank > oldRank) reason = "quality_upgrade";
      else if (oldScore !== null && candidate.formatScore > oldScore && revisionSafe) reason = "format_score_upgrade";
      else if (revisionSafe && revisions!.every(old => isStrictRevisionUpgrade(revision, old!))) reason = "revision_upgrade";
    }
    const witness: VideoUpgradeAdmission = { version: 1, resourceRef: target.resourceRef, slotKey: slotKey ?? "default", representationId, capturedAt: nowIso(), policyDigest: videoHistoryDigest(policy), profileId: policy.profileId, candidateDigest: videoCandidateDigest(candidate), targetDigest: videoTargetDigest(target), grabBindingDigest: null, oldQuality, newQuality: candidate.quality, oldScore, newScore: candidate.formatScore, oldRank, newRank, cutoffRank, upgradesAllowed: policy.upgradesAllowed, revisionSafe, strictRevisionUpgrade: revisionSafe && revisions!.every(old => isStrictRevisionUpgrade(revision, old!)), reason, baseline: assets.map(asset => ({ id: asset.id, fingerprint: videoAssetFingerprint(asset), formatEvidenceDigest: videoFormatEvidenceDigest(overrides.get(asset.id)) })) };
    return Buffer.byteLength(JSON.stringify(witness)) <= 65536 ? witness : null;
  } catch { return null; }
}
const videoTargetDigest = (target: DecisionTarget) => videoHistoryDigest({ ...target, explanationContext: undefined });
export type VideoHistoryCandidate = Pick<CandidateEvaluation, "groupKey" | "title" | "sizeBytes" | "quality" | "formatScore" | "protocol">;
export const videoCandidateDigest = (candidate: VideoHistoryCandidate) => videoHistoryDigest([candidate.groupKey, candidate.title, candidate.sizeBytes, candidate.quality, candidate.formatScore, candidate.protocol]);
export const videoGrabBindingDigest = (grab: Pick<GrabsTable, "id" | "resource_ref" | "correlation_id" | "release_title" | "indexer_id" | "download_client_id" | "representation_slot_key" | "representation_slot_id" | "idempotency_key">) => videoHistoryDigest([grab.id, grab.resource_ref, grab.correlation_id, grab.release_title, grab.indexer_id, grab.download_client_id, grab.representation_slot_key, grab.representation_slot_id, grab.idempotency_key]);
/** Pure memory check AFTER the unchanged fresh dispatch evaluation; never changes authorization. */
export function matchingVideoUpgradeAdmission(witness: VideoUpgradeAdmission | null, target: DecisionTarget, policy: DecisionPolicy, candidate: CandidateEvaluation | undefined): VideoUpgradeAdmission | null {
  try { return witness && candidate?.accepted && !candidate.pending && candidate.rejections.length === 0 && witness.targetDigest === videoTargetDigest(target) && witness.policyDigest === videoHistoryDigest(policy) && witness.candidateDigest === videoCandidateDigest(candidate) ? witness : null; } catch { return null; }
}
/** AFTER adapter response only. Missing/crashed persistence is unknown, never a reason to resend. */
export async function persistVideoUpgradeAdmission(db: Db, grabId: string, resourceRef: string, slotKey: string | null, witness: VideoUpgradeAdmission | null, correlationId: string, selected?: { candidate: VideoHistoryCandidate; group: { key: string; title: string; sizeBytes: number | null }; sourceIndexerId: string }): Promise<void> {
  if (!/^(movie|episode|season):/i.test(resourceRef)) return;
  try {
    const grab = await db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirst();
    const bound = grab && witness && selected && grab.resource_ref === resourceRef && grab.correlation_id === correlationId && grab.indexer_id === selected.sourceIndexerId && grab.release_title === selected.group.title && selected.candidate.groupKey === selected.group.key && selected.candidate.title === selected.group.title && selected.candidate.sizeBytes === selected.group.sizeBytes && witness.candidateDigest === videoCandidateDigest(selected.candidate) && witness.resourceRef === resourceRef && witness.slotKey === (slotKey ?? "default") && witness.representationId === grab.representation_slot_id
      ? { ...witness, grabBindingDigest: videoGrabBindingDigest(grab) } : null;
    await db.insertInto("video_upgrade_admissions").values({ grab_id: grabId, record_kind: "admission", sequence_value: null, resource_ref: resourceRef, correlation_id: correlationId, slot_key: slotKey, captured_at: nowIso(), witness: bound ? JSON.stringify(bound) : null }).onConflict(conflict => conflict.column("grab_id").doNothing()).execute();
  } catch { /* Later import records unconfirmed history rather than inventing a witness. */ }
}
