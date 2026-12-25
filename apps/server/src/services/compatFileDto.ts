/** The file fields Radarr/Sonarr clients read from movieFile/episodeFile, built from recorded facts only. */
export interface CompatFileSource {
  path: string;
  size_bytes: number | string | null;
  media_info: string | null;
  import_quality: string | null;
  created_at: string;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const positive = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

/** Recorded quality name first ("Bluray-2160p"), else the probed frame (width counts for scope films). */
function resolutionOf(qualityName: string | null, width: number | null, height: number | null): number | null {
  const named = qualityName ? /(\d{3,4})p\b/i.exec(qualityName) : null;
  if (named) return Number(named[1]);
  if (height === null) return null;
  const effective = Math.max(height, width === null ? 0 : (width * 9) / 16);
  for (const step of [2160, 1440, 1080, 720, 576, 480]) if (effective >= step * 0.9) return step;
  return 360;
}

export function compatFileDto(id: number, file: CompatFileSource): Record<string, unknown> {
  let info: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(file.media_info ?? "null");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) info = parsed as Record<string, unknown>;
  } catch {
    info = null;
  }
  const video = info?.video && typeof info.video === "object" && !Array.isArray(info.video)
    ? (info.video as Record<string, unknown>) : null;
  const audio = Array.isArray(info?.audio) && info.audio[0] && typeof info.audio[0] === "object"
    ? (info.audio[0] as Record<string, unknown>) : null;
  const width = positive(video?.width), height = positive(video?.height);
  const qualityName = text(file.import_quality);
  const resolution = resolutionOf(qualityName, width, height);
  const hdr = Array.isArray(video?.hdrFormats) ? video.hdrFormats.filter((v): v is string => typeof v === "string") : [];
  const mediaInfo: Record<string, unknown> = {};
  if (text(video?.codec)) mediaInfo.videoCodec = text(video?.codec);
  if (positive(video?.bitDepth)) mediaInfo.videoBitDepth = positive(video?.bitDepth);
  if (width !== null && height !== null) mediaInfo.resolution = `${width}x${height}`;
  if (hdr.length) mediaInfo.videoDynamicRangeType = hdr.join(" ");
  if (text(audio?.codec)) mediaInfo.audioCodec = text(audio?.codec);
  if (positive(audio?.channels)) mediaInfo.audioChannels = positive(audio?.channels);
  if (positive(info?.durationSeconds)) {
    const s = Math.round(positive(info?.durationSeconds)!);
    mediaInfo.runTime = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map(n => String(n).padStart(2, "0")).join(":");
  }
  const size = Number(file.size_bytes ?? 0);
  return {
    id,
    path: file.path,
    relativePath: file.path.split(/[\\/]/).pop(),
    size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
    dateAdded: file.created_at,
    ...(qualityName || resolution !== null
      ? { quality: { quality: { name: qualityName ?? `${resolution}p`, ...(resolution !== null ? { resolution } : {}) } } }
      : {}),
    ...(Object.keys(mediaInfo).length ? { mediaInfo } : {}),
  };
}
