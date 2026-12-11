import { createHash } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";
import { parseRelease } from "@mediarr/release-engine";
import { capturePlacementIdentity, parsePlacementIdentity, importOperationsForPlan, type ImportPlan, type PlacementIdentity } from "@mediarr/storage";

const languages: Record<string, string> = { dutch: "nl", english: "en", french: "fr", german: "de", italian: "it", spanish: "es", russian: "ru", korean: "ko",
  japanese: "ja", chinese: "zh", hindi: "hi", danish: "da", swedish: "sv", norwegian: "no", finnish: "fi", polish: "pl", portuguese: "pt" };
export const videoClaimIdentityDigest = (identity: PlacementIdentity) => createHash("sha256").update(JSON.stringify(identity)).digest("hex");
export function videoReleaseLanguageClaim(releaseTitle: string): { claimedLanguage: string | null; reason: "single-language" | "ambiguous" | "unlabelled" | "unsupported" } {
  if (!releaseTitle || releaseTitle.length > 4096) return { claimedLanguage: null, reason: "unsupported" };
  const tags = parseRelease(releaseTitle).languages;
  if (!tags.length) return { claimedLanguage: null, reason: "unlabelled" };
  if (tags.includes("multi") || tags.includes("dual-audio") || tags.length > 1) return { claimedLanguage: null, reason: "ambiguous" };
  const language = languages[tags[0]!];
  return language ? { claimedLanguage: language, reason: "single-language" } : { claimedLanguage: null, reason: "unsupported" };
}

/** Append-only observation of the original release and the exact journal-placed regular file.
 * Legacy/path-only completion is unknown. Replays never stamp a later same-path object.
 */
export async function recordVideoReleaseClaims(trx: Db, grabId: string, planId: string | null, paths: readonly string[]): Promise<void> {
  if (!trx.isTransaction) throw new Error("Video release claims require the import completion transaction");
  if (!planId || !paths.length || paths.length > 4096) return;
  const grab = await trx.selectFrom("grabs").select(["status", "resource_ref", "release_title", "correlation_id", "import_plan_id"]).where("id", "=", grabId).executeTakeFirst();
  if (!grab || grab.status !== "imported" || grab.import_plan_id !== planId || !/^(movie|episode|season|seasons|series):/.test(grab.resource_ref ?? "")) return;
  const journal = await trx.selectFrom("import_plans").select(["plan", "status", "correlation_id"]).where("id", "=", planId).executeTakeFirst();
  if (!journal || journal.status !== "completed" || journal.correlation_id !== grab.correlation_id || Buffer.byteLength(journal.plan) > 1_048_576) return;
  let plan: ImportPlan;
  try { plan = JSON.parse(journal.plan) as ImportPlan; if (plan.id !== planId || !Array.isArray(plan.files) || plan.files.length > 4096) return; } catch { return; }
  let expected: ReturnType<typeof importOperationsForPlan>; try { expected = importOperationsForPlan(plan); } catch { return; }
  if (expected.length > 32768) return;
  const operations = await trx.selectFrom("file_operations").select(["step_index", "kind", "target_path", "source_path", "expected", "state"])
    .where("plan_id", "=", planId).where("state", "=", "done").where("kind", "in", ["hardlink", "reflink", "place"]).limit(4097).execute();
  if (operations.length > 4096) return;
  const selected = new Set(paths), media = new Set(plan.files.filter(file => file.role === "media" && typeof file.targetPath === "string").map(file => file.targetPath));
  const identities = new Map<string, PlacementIdentity>();
  const ambiguous = new Set<string>();
  for (const operation of operations) {
    if (!operation.target_path || !selected.has(operation.target_path) || !media.has(operation.target_path) || operation.expected.length > 64000) continue;
    const original = expected[operation.step_index];
    if (!original || original.kind !== operation.kind || original.source_path !== operation.source_path || original.target_path !== operation.target_path) continue;
    try {
      const { placementIdentity, targetReceipt: _target, ...source } = JSON.parse(operation.expected) as Record<string, unknown>;
      const base = JSON.parse(original.expected) as Record<string, unknown>, identity = parsePlacementIdentity(placementIdentity);
      if (!identity || Object.keys(base).length !== Object.keys(source).length || Object.keys(base).some(key => source[key] !== base[key]) || identity.sizeBytes !== base.sizeBytes) continue;
      const planned = plan.files.find(file => file.targetPath === operation.target_path);
      if (!planned || identity.deviceId !== planned.targetDevice || ((operation.kind === "hardlink" || base.placeMode === "rename-source") &&
          (identity.deviceId !== base.sourceDevice || identity.inode !== base.sourceInode))) continue;
      if (_target !== undefined) {
        if (!_target || typeof _target !== "object" || Array.isArray(_target)) continue;
        const receipt = _target as Record<string, unknown>;
        if (receipt.deviceId !== identity.deviceId || receipt.inode !== identity.inode || receipt.sizeBytes !== identity.sizeBytes) continue;
      }
      if (identities.has(operation.target_path)) { ambiguous.add(operation.target_path); continue; }
      identities.set(operation.target_path, identity);
    } catch { /* an unknown or malformed receipt grants no claim */ }
  }
  const claim = videoReleaseLanguageClaim(grab.release_title), releaseDigest = createHash("sha256").update(grab.release_title).digest("hex");
  const rows = [];
  for (let offset = 0; offset < paths.length; offset += 200) {
    const assets = await trx.selectFrom("file_assets").select(["id", "path", "device_id", "inode", "size_bytes", "mtime"])
      .where("path", "in", paths.slice(offset, offset + 200)).where("missing_since", "is", null).execute();
    for (const asset of assets) {
      const identity = identities.get(asset.path);
      if (!identity || ambiguous.has(asset.path) || identity.deviceId !== asset.device_id || identity.inode !== asset.inode || identity.sizeBytes !== Number(asset.size_bytes) || identity.mtime !== asset.mtime) continue;
      const current = await capturePlacementIdentity(asset.path).catch(() => null);
      if (!current || JSON.stringify(current) !== JSON.stringify(identity)) continue;
      rows.push({ file_asset_id: asset.id, grab_id: grabId, import_plan_id: planId, source_digest: videoClaimIdentityDigest(identity), release_digest: releaseDigest,
        resource_ref: grab.resource_ref!, claimed_language: claim.claimedLanguage, claim_reason: claim.reason, source_identity: JSON.stringify(identity), recorded_at: nowIso() });
    }
  }
  for (let offset = 0; offset < rows.length; offset += 100) await trx.insertInto("video_file_release_claims").values(rows.slice(offset, offset + 100))
    .onConflict(c => c.columns(["file_asset_id", "grab_id", "import_plan_id"]).doNothing()).execute();
}
