import { createHash } from "node:crypto";
import type { VideoComparison } from "@mediarr/contracts";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { normalizeVideoEvidenceLanguage, recordedVideoLanguageAnalysis } from "./videoLanguageEvidence.js";

export const videoComparisonDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export interface ComparisonAsset {
  id: string; path: string | null; size_bytes: string; mtime: string | null; media_info: string | null;
  import_quality: string | null; device_id: string | null; inode: string | null; quick_hash: string | null; evidence_oversized: number;
}
export interface ComparisonFormatOverride { file_asset_id: string; format_ids: string | null; device_id: string | null; inode: string | null; size_bytes: string; quick_hash: string | null; active: number; evidence_oversized: number }
export interface ComparisonAudioOverride { file_asset_id: string; audio_languages: string | null; analysed_languages: string | null; file_fingerprint: string | null; evidence_oversized: number }
export interface ComparisonSubtitle { id: string; media_file_asset_id: string; language: string; kind: string; created_at: string; superseded_at: string | null; evidence_oversized: number }
type State = "known" | "unknown" | "stale";
const aggregate = (...states: State[]): State => states.includes("stale") ? "stale" : states.includes("unknown") ? "unknown" : "known";
const strings = (values: string[]) => [...new Set(values)].sort();
const codec = (value: unknown): string | null => typeof value === "string" && /^[a-zA-Z0-9._+-]{1,80}$/.test(value) ? value : null;
const dimension = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

/** Recorded explicit IDs, not filename matches. Unknown/stale/dangling data never becomes zero. */
export function recordedComparisonFormatScore(asset: ComparisonAsset, row: ComparisonFormatOverride | undefined, policy: DecisionPolicy, domain: "movie" | "series"): number | null {
  if (!row || row.active !== 1 || row.evidence_oversized || !row.format_ids || !asset.device_id || !asset.inode || !asset.quick_hash || row.device_id !== asset.device_id || row.inode !== asset.inode || row.quick_hash !== asset.quick_hash || row.size_bytes !== asset.size_bytes) return null;
  try {
    const ids: unknown = JSON.parse(row.format_ids);
    if (!Array.isArray(ids) || ids.length > 1000 || ids.some(id => typeof id !== "string" || id.length > 100) || new Set(ids).size !== ids.length) return null;
    let score = 0;
    for (const id of ids as string[]) {
      const format = policy.formats.find(format => format.id === id); if (!format) return null;
      if (format.mediaDomains !== undefined && format.mediaDomains !== null && (!Array.isArray(format.mediaDomains) || format.mediaDomains.some(domain => typeof domain !== "string"))) return null;
      if (format.mediaDomains == null || format.mediaDomains.includes(domain)) {
        const weight = policy.formatScores[id] ?? 0; if (typeof weight !== "number" || !Number.isFinite(weight)) return null;
        score += weight; if (!Number.isFinite(score)) return null;
      }
    }
    return score;
  } catch { return null; }
}
/** Only identical known device+inode aliases with coherent sizes are collapsed. No hash/size guesses. */
export function recordedComparisonSize(assets: readonly ComparisonAsset[]): VideoComparison["size"] {
  let total = 0, aliases = 0, physicalIdentityComplete = true, known = true;
  const seen = new Map<string, number>();
  for (const asset of assets) {
    const bytes = Number(asset.size_bytes);
    if (!/^\d+$/.test(asset.size_bytes) || !Number.isSafeInteger(bytes) || bytes < 0) { known = false; continue; }
    const key = asset.device_id && asset.inode ? JSON.stringify([asset.device_id, asset.inode]) : null;
    if (!key) physicalIdentityComplete = false;
    if (key && seen.has(key)) { if (seen.get(key) !== bytes) { known = false; physicalIdentityComplete = false; } else aliases++; continue; }
    if (key) seen.set(key, bytes);
    total += bytes; if (!Number.isSafeInteger(total)) known = false;
  }
  return { bytes: known ? total : null, basis: "recorded-media-bytes", physicalIdentityComplete, deduplicatedAliases: aliases };
}

/** Pure projection. Arrays contain positive recorded facts only; unknown never means absent. */
export function projectVideoComparisonAsset(asset: ComparisonAsset, score: number | null, correctedAudio: { languages: string[]; override: "live" | "stale" | "none" } | undefined, external: readonly ComparisonSubtitle[], now = new Date()): VideoComparison["files"][number] {
  const analysis = recordedVideoLanguageAnalysis(asset.media_info, asset.mtime);
  let raw: Record<string, unknown> | null = null;
  try { const value = JSON.parse(asset.media_info ?? "null"); if (value && typeof value === "object" && !Array.isArray(value)) raw = value as Record<string, unknown>; } catch { /* Explicit unknown below. */ }
  const recordedAt = typeof raw?.analyzedAt === "string" ? Date.parse(raw.analyzedAt) : NaN;
  const validProbe = !analysis.analysisUnknown && Number.isFinite(recordedAt) && recordedAt <= now.getTime();
  const stale = analysis.stale;
  const videoRaw = validProbe && raw?.video && typeof raw.video === "object" && !Array.isArray(raw.video) ? raw.video as Record<string, unknown> : null;
  const width = dimension(videoRaw?.width), height = dimension(videoRaw?.height), videoCodec = codec(videoRaw?.codec);
  const videoState: State = stale ? "stale" : validProbe && width !== null && height !== null && videoCodec !== null ? "known" : "unknown";
  const audioRaw = validProbe && Array.isArray(raw?.audio) && raw.audio.length <= 64 ? raw.audio : [];
  const codecs = strings(audioRaw.flatMap(stream => { const value = stream && typeof stream === "object" && !Array.isArray(stream) ? codec((stream as Record<string, unknown>).codec) : null; return value ? [value] : []; }));
  const codecState: State = stale ? "stale" : validProbe && audioRaw.every(stream => stream && typeof stream === "object" && !Array.isArray(stream) && codec((stream as Record<string, unknown>).codec) !== null) ? "known" : "unknown";
  const corrected = correctedAudio?.override === "live";
  const rawLanguages = corrected ? correctedAudio.languages : validProbe ? analysis.audio.map(entry => entry.language) : [];
  const languages = strings(rawLanguages.flatMap(value => { const normalized = normalizeVideoEvidenceLanguage(value); return normalized ? [normalized] : []; }));
  const languageState: State = corrected ? languages.length === new Set(rawLanguages).size ? "known" : "unknown" : stale ? "stale" : validProbe && !analysis.audioUnknown ? "known" : "unknown";
  const embedded = validProbe ? strings(analysis.embedded.map(entry => entry.language)) : [];
  const embeddedState: State = stale ? "stale" : validProbe && !analysis.subtitleUnknown ? "known" : "unknown";
  const selected = external.slice(0, 128), externalLanguages: string[] = []; let externalKnown = external.length <= 128;
  for (const entry of selected) {
    const language = normalizeVideoEvidenceLanguage(entry.language), at = Date.parse(entry.created_at);
    if (!language || entry.kind !== "external" || entry.superseded_at !== null || !Number.isFinite(at) || at > now.getTime()) { externalKnown = false; continue; }
    externalLanguages.push(language);
  }
  const externalState: State = externalKnown ? "known" : "unknown";
  return {
    id: asset.id, quality: typeof asset.import_quality === "string" && asset.import_quality.length > 0 && asset.import_quality.length <= 80 && asset.import_quality !== "Unknown" ? asset.import_quality : null,
    video: { width, height, codec: videoCodec, state: videoState },
    audio: { languages, codecs, languageState, codecState, state: aggregate(languageState, codecState), source: corrected ? "live-operator-correction" : "recorded-analysis", atmos: "unknown" },
    subtitles: { embedded, external: strings(externalLanguages), embeddedState, externalState, state: aggregate(embeddedState, externalState) },
    formatScore: score, formatScoreSource: score === null ? "unknown" : "live-explicit-ids",
  };
}
