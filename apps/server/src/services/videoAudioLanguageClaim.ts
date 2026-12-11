import { sql, type Db } from "@mediarr/database";
import type { TechnicalMediaInfo, PlacementIdentity } from "@mediarr/storage";
import { parsePlacementIdentity } from "@mediarr/storage";
import { videoClaimIdentityDigest } from "@mediarr/acquisition";
import { normalizeVideoEvidenceLanguage } from "./videoLanguageEvidence.js";

export interface AudioLanguageClaimView {
  state: "match" | "mismatch" | "unknown";
  claimedLanguage: string | null;
  measuredLanguages: string[];
  source: "import-release-claim" | null;
  reason: "legacy-unbound" | "source-changed" | "ambiguous-claim" | "untagged-audio" | "multiple-languages" | "different-language" | null;
  analyzedAt: string | null;
}
const supported = new Set(["nl", "en", "fr", "de", "it", "es", "ru", "ko", "ja", "zh", "hi", "da", "sv", "no", "fi", "pl", "pt"]);
const unknown = (reason: NonNullable<AudioLanguageClaimView["reason"]>, at: string | null = null): AudioLanguageClaimView => ({ state: "unknown", claimedLanguage: null, measuredLanguages: [], source: null, reason, analyzedAt: at });
export function analysisPlacementIdentity(raw: unknown): PlacementIdentity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return parsePlacementIdentity({ version: 1, type: "file", ...raw });
}
function measured(info: Pick<TechnicalMediaInfo, "audio">) {
  const languages = new Set<string>();
  let incomplete = !Array.isArray(info.audio) || info.audio.length === 0 || info.audio.length > 64;
  for (const stream of (Array.isArray(info.audio) ? info.audio : []).slice(0, 64)) {
    const normalized = normalizeVideoEvidenceLanguage(stream?.language)?.split("-")[0] ?? null;
    if (!normalized || !supported.has(normalized)) incomplete = true;
    else languages.add(normalized);
  }
  return { languages: [...languages].sort().slice(0, 16), incomplete: incomplete || languages.size > 16 };
}
/** Analysis only: read one exact physical-source group, with SQL semantic uniqueness instead of
 * choosing an oldest/newest receipt. No file/hash/provider work belongs on its later GET projection.
 */
export async function evaluateAudioLanguageClaim(db: Db, fileAssetId: string, identity: PlacementIdentity, info: TechnicalMediaInfo): Promise<AudioLanguageClaimView> {
  const rows = await db.selectFrom("video_file_release_claims")
    .select(eb => [eb.fn.countAll<number>().as("n"), eb.fn.min("claimed_language").as("language"),
      sql<number>`count(distinct coalesce(claimed_language, 'unknown:' || claim_reason))`.as("semantics"), eb.fn.min("claim_reason").as("reason"),
      sql<number>`case when exists(select 1 from video_file_release_claims prior where prior.file_asset_id=${fileAssetId}) then 1 else 0 end`.as("has_receipt")])
    .where("file_asset_id", "=", fileAssetId).where("source_digest", "=", videoClaimIdentityDigest(identity))
    .where("source_identity", "=", JSON.stringify(identity)).executeTakeFirstOrThrow();
  if (Number(rows.n) < 1) return unknown(Number(rows.has_receipt) ? "source-changed" : "legacy-unbound", info.analyzedAt);
  const facts = measured(info), base = { source: "import-release-claim" as const, analyzedAt: info.analyzedAt, measuredLanguages: facts.languages };
  if (Number(rows.semantics) !== 1 || rows.reason !== "single-language" || !rows.language || !supported.has(rows.language))
    return { ...base, state: "unknown", claimedLanguage: null, reason: "ambiguous-claim" };
  const claimedLanguage = rows.language;
  if (facts.incomplete) return { ...base, state: "unknown", claimedLanguage, reason: "untagged-audio" };
  if (facts.languages.length !== 1) return { ...base, state: "unknown", claimedLanguage, reason: "multiple-languages" };
  const matches = facts.languages[0] === claimedLanguage;
  return { ...base, state: matches ? "match" : "mismatch", claimedLanguage, reason: matches ? null : "different-language" };
}

/** Recorded-witness projection, not a live filesystem certification. A later inventory change
 * suppresses the warning; legacy analysis never manufactures an original release claim.
 */
export function audioLanguageClaimForAsset(asset: { media_info: string | null; device_id: string | null; inode: string | null; size_bytes: number | string;
  mtime: string | null; missing_since: string | null; post_processing_until?: string | null }): AudioLanguageClaimView {
  if (asset.missing_since !== null || asset.post_processing_until && asset.post_processing_until > new Date().toISOString()) return unknown("source-changed");
  try {
    if (!asset.media_info || asset.media_info.length > 2_000_000) return unknown("legacy-unbound");
    const info = JSON.parse(asset.media_info) as { sourceIdentity?: unknown; audioLanguageClaim?: AudioLanguageClaimView; analyzedAt?: unknown };
    const identity = analysisPlacementIdentity(info.sourceIdentity);
    if (!identity) return unknown("legacy-unbound");
    if (identity.sizeBytes !== Number(asset.size_bytes) || asset.device_id !== null && identity.deviceId !== asset.device_id ||
        asset.inode !== null && identity.inode !== asset.inode || asset.mtime !== null && identity.mtime !== asset.mtime) return unknown("source-changed");
    const view = info.audioLanguageClaim;
    if (!view || !["match", "mismatch", "unknown"].includes(view.state) || ![null, "legacy-unbound", "source-changed", "ambiguous-claim", "untagged-audio", "multiple-languages", "different-language"].includes(view.reason) ||
        ![null, "import-release-claim"].includes(view.source) || view.claimedLanguage !== null && !supported.has(view.claimedLanguage) ||
        !Array.isArray(view.measuredLanguages) || view.measuredLanguages.length > 16 || view.measuredLanguages.some(language => !supported.has(language)) ||
        new Set(view.measuredLanguages).size !== view.measuredLanguages.length || typeof view.analyzedAt !== "string" || !Number.isFinite(Date.parse(view.analyzedAt)) ||
        view.analyzedAt !== info.analyzedAt || Date.parse(view.analyzedAt) > Date.now()) return unknown("legacy-unbound");
    if (view.source === null && (view.claimedLanguage !== null || view.measuredLanguages.length)) return unknown("legacy-unbound");
    if (view.source !== null && (asset.device_id === null || asset.inode === null || asset.mtime === null)) return unknown("source-changed");
    if (view.state !== "unknown" && (view.source !== "import-release-claim" || view.claimedLanguage === null || view.measuredLanguages.length !== 1 ||
        (view.state === "match" ? view.reason !== null || view.measuredLanguages[0] !== view.claimedLanguage : view.reason !== "different-language" || view.measuredLanguages[0] === view.claimedLanguage))) return unknown("legacy-unbound");
    return { state: view.state, claimedLanguage: view.claimedLanguage, measuredLanguages: [...view.measuredLanguages].sort(), source: view.source, reason: view.reason, analyzedAt: view.analyzedAt };
  } catch { return unknown("legacy-unbound"); }
}
