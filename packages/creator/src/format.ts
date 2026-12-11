/**
 * Translate a Mediarr REPRESENTATION policy into an extractor format selector. Mediarr's product
 * model is the representation (Archive Master 2160p / Compatibility 1080p H.264 / Audio Archive) —
 * NOT raw yt-dlp format strings. This function is the single translation point; the resolved
 * selector is persisted in the extraction snapshot. The extractor's advertised/selected format is
 * evidence — Media Truth verifies the actual file afterwards.
 */

export interface CreatorRepresentation {
  key: string; // e.g. "archive" | "compat" | "audio"
  label: string;
  audioOnly?: boolean;
  maxHeight?: number | null; // 2160, 1080, ...
  preferVideoCodec?: "av1" | "vp9" | "h264" | "any";
  preferAudioCodec?: "opus" | "aac" | "any";
  hdr?: boolean;
  container?: "mkv" | "mp4" | "webm" | null;
}

const VCODEC_RE: Record<string, string> = { av1: "av01", vp9: "vp9", h264: "avc1" };
const ACODEC_RE: Record<string, string> = { opus: "opus", aac: "mp4a|aac" };

export function representationToFormatSelector(rep: CreatorRepresentation): string {
  if (rep.audioOnly) {
    const ac = rep.preferAudioCodec && rep.preferAudioCodec !== "any" ? `[acodec~='${ACODEC_RE[rep.preferAudioCodec]}']` : "";
    return `bestaudio${ac}/bestaudio/best`;
  }
  const heightCap = rep.maxHeight ? `[height<=${rep.maxHeight}]` : "";
  const vc = rep.preferVideoCodec && rep.preferVideoCodec !== "any" ? `[vcodec^='${VCODEC_RE[rep.preferVideoCodec]}']` : "";
  const hdr = rep.hdr ? "[dynamic_range!='SDR']" : "";
  const bestVideo = `bestvideo${heightCap}${vc}${hdr}`;
  const acPref = rep.preferAudioCodec && rep.preferAudioCodec !== "any" ? `[acodec~='${ACODEC_RE[rep.preferAudioCodec]}']` : "";
  // prefer the codec-constrained pair, then fall back progressively (never fail to a wrong height)
  return `${bestVideo}+bestaudio${acPref}/bestvideo${heightCap}+bestaudio/best${heightCap}/best`;
}

/** Sensible built-in representations mirroring the M17 representation spirit for creator media. */
export const CREATOR_REPRESENTATIONS: Record<string, CreatorRepresentation> = {
  archive: { key: "archive", label: "Archive Master", maxHeight: 2160, preferVideoCodec: "av1", preferAudioCodec: "opus", hdr: true, container: "mkv" },
  compat: { key: "compat", label: "Compatibility", maxHeight: 1080, preferVideoCodec: "h264", preferAudioCodec: "aac", container: "mp4" },
  audio: { key: "audio", label: "Audio Archive", audioOnly: true, preferAudioCodec: "opus" },
};
