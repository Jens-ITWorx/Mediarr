import { t } from "../i18n/messages.js";

/**
 * FS040: HDR formats as their own, named chips — "Dolby Vision profile 8", "HDR10", "HLG" — instead
 * of bare probe tokens among the codec chips.
 */
export function hdrChips(video: Record<string, unknown>): string[] {
  const formats = Array.isArray(video.hdrFormats) ? video.hdrFormats.filter((v): v is string => typeof v === "string") : [];
  const profile = typeof video.dvProfile === "number" && Number.isInteger(video.dvProfile) ? video.dvProfile : null;
  return formats.map((format) => {
    if (format === "DV") return profile !== null ? t("fileSpec.dolbyVisionProfile", { profile }) : t("fileSpec.dolbyVision");
    return format;
  });
}

/** Below this a 1080p video is visibly starved; 2 Mbps is the floor named in FS038. */
const LOW_1080P_BPS = 2_000_000;

/**
 * FS038: the bitrate a file plays at. The probe's own figure wins; without it the average is size
 * over duration (marked as estimated). A 1080p-or-better video under 2 Mbps is flagged as low.
 */
export function fileBitrate(
  info: { bitrate?: unknown; durationSeconds?: unknown },
  sizeBytes: number | null | undefined,
  height: number | null
): { bps: number; estimated: boolean; low: boolean } | null {
  let bps: number | null = null;
  let estimated = false;
  if (typeof info.bitrate === "number" && Number.isFinite(info.bitrate) && info.bitrate > 0) bps = info.bitrate;
  else if (
    typeof sizeBytes === "number" && sizeBytes > 0 &&
    typeof info.durationSeconds === "number" && Number.isFinite(info.durationSeconds) && info.durationSeconds > 0
  ) {
    bps = (sizeBytes * 8) / info.durationSeconds;
    estimated = true;
  }
  if (bps === null) return null;
  return { bps, estimated, low: height !== null && height >= 900 && bps < LOW_1080P_BPS };
}

export function bitrateLabel(bitrate: { bps: number; estimated: boolean }, formatNumber: (n: number) => string): string {
  const mbps = bitrate.bps / 1_000_000;
  const value = mbps >= 1 ? t("fileSpec.mbps", { value: formatNumber(Math.round(mbps * 10) / 10) }) : t("fileSpec.kbps", { value: formatNumber(Math.round(bitrate.bps / 1000)) });
  return bitrate.estimated ? t("fileSpec.estimated", { value }) : value;
}

/** VI031: a file path as its folder (shown dimmed) and its file name (shown in full ink). */
export function splitFilePath(path: string): { folder: string; name: string } {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut < 0 ? { folder: "", name: path } : { folder: path.slice(0, cut + 1), name: path.slice(cut + 1) };
}

/**
 * AU-E02: a scope or flat crop keeps the full width but loses height (3840×1600 is 2160p, 1920×800 is
 * 1080p), so the class is the larger of what the width and the height say.
 */
export function resolutionChip(video: Record<string, unknown>): string | null {
  const height = typeof video.height === "number" && video.height > 0 ? video.height : null;
  const width = typeof video.width === "number" && video.width > 0 ? video.width : null;
  if (height === null && width === null) return null;
  const byWidth = width === null ? 0 : width >= 3200 ? 4 : width >= 1700 ? 3 : width >= 1200 ? 2 : 1;
  const byHeight = height === null ? 0 : height >= 1800 ? 4 : height >= 900 ? 3 : height >= 650 ? 2 : 1;
  return (["SD", "SD", "720p", "1080p", "4K"] as const)[Math.max(byWidth, byHeight)]!;
}
