/**
 * Media information for file names, written the way Radarr and Sonarr write it
 * ("{Quality Title} {MediaInfo VideoDynamicRange} {MediaInfo Simple} {MediaInfo AudioChannels}"
 * gives "WEBDL-2160p HDR AV1 EAC3 5.1"), so a library moved from them keeps its names.
 *
 * Two sources feed it: a Mediarr ffprobe analysis (ffprobe codec names such as "hevc", "eac3")
 * and media information the donor reported at migration (already formatted, such as "x265",
 * "DTS-HD MA", channels 5.1). Formatting leaves donor-formatted values as they are.
 */

export interface NamingMediaInfo {
  videoCodec: string | null;
  /** HDR formats ("HDR10", "DV", "HLG", or a donor's "DV HDR10"); empty = SDR */
  hdrFormats: string[];
  audioCodec: string | null;
  /** ffprobe audio profile, when known ("DTS-HD MA", "Dolby TrueHD + Dolby Atmos") */
  audioProfile: string | null;
  /** ffprobe channel count (6) or a donor's decimal layout (5.1) */
  audioChannels: number | null;
}

const text = (value: unknown, max = 80): string | null =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;

/** Reads stored file media information (file_assets.media_info, JSON text or object). */
export function namingMediaInfo(stored: unknown): NamingMediaInfo | null {
  let value = stored;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const info = value as {
    video?: { codec?: unknown; hdrFormats?: unknown } | null;
    audio?: { codec?: unknown; profile?: unknown; channels?: unknown }[];
  };
  const audio = Array.isArray(info.audio) ? info.audio[0] : undefined;
  const channels = audio?.channels;
  const hdr = Array.isArray(info.video?.hdrFormats)
    ? (info.video!.hdrFormats as unknown[]).flatMap((format) => (text(format, 40) ? [text(format, 40)!] : []))
    : [];
  return {
    videoCodec: text(info.video?.codec),
    hdrFormats: hdr.filter((format) => !/^sdr$/i.test(format)),
    audioCodec: text(audio?.codec),
    audioProfile: text(audio?.profile),
    audioChannels:
      typeof channels === "number" && Number.isFinite(channels) && channels > 0 && channels < 64
        ? channels
        : null,
  };
}

/** Radarr/Sonarr video codec name. x264/x265 come from the release name, as Sonarr falls back to. */
export function formatVideoCodec(codec: string | null, sourceName?: string | null): string | null {
  if (!codec) return null;
  const source = sourceName ?? "";
  switch (codec.toLowerCase()) {
    case "hevc":
    case "h265":
      return /x\.?265/i.test(source) ? "x265" : "h265";
    case "h264":
    case "avc":
      return /x\.?264/i.test(source) ? "x264" : "h264";
    case "av1":
      return "AV1";
    case "vp9":
      return "VP9";
    case "vp8":
      return "VP8";
    case "mpeg2video":
      return "MPEG2";
    case "mpeg1video":
      return "MPEG";
    case "vc1":
      return "VC1";
    case "mpeg4":
      return /xvid/i.test(source) ? "XviD" : /divx/i.test(source) ? "DivX" : "MPEG4";
    case "msmpeg4v3":
      return "DivX";
    case "wmv3":
      return "WMV";
    default:
      return codec;
  }
}

/** Radarr/Sonarr audio codec name, with DTS and Atmos variants from the ffprobe profile. */
export function formatAudioCodec(codec: string | null, profile?: string | null): string | null {
  if (!codec) return null;
  const p = profile ?? "";
  const atmos = /atmos/i.test(p);
  switch (codec.toLowerCase()) {
    case "aac":
      return "AAC";
    case "ac3":
      return "AC3";
    case "eac3":
      return atmos ? "EAC3 Atmos" : "EAC3";
    case "truehd":
      return atmos ? "TrueHD Atmos" : "TrueHD";
    case "dts":
      return /dts:x/i.test(p)
        ? "DTS-X"
        : /hd ma/i.test(p)
          ? "DTS-HD MA"
          : /hra/i.test(p)
            ? "DTS-HD HRA"
            : /dts-es/i.test(p)
              ? "DTS-ES"
              : "DTS";
    case "flac":
      return "FLAC";
    case "opus":
      return "Opus";
    case "mp3":
      return "MP3";
    case "mp2":
      return "MP2";
    case "vorbis":
      return "Vorbis";
    case "alac":
      return "ALAC";
    case "wmav2":
      return "WMA";
    default:
      return /^pcm_/i.test(codec) ? "PCM" : codec;
  }
}

/** "5.1" from 6 channels (ffprobe) or 5.1 (donor); null when unknown. */
export function formatAudioChannels(channels: number | null): string | null {
  if (channels === null) return null;
  if (!Number.isInteger(channels)) return channels.toFixed(1);
  const layouts: Record<number, string> = { 1: "1.0", 2: "2.0", 3: "2.1", 6: "5.1", 7: "6.1", 8: "7.1" };
  return layouts[channels] ?? `${channels}.0`;
}

/** "DV HDR10" style: Dolby Vision first, as Radarr/Sonarr write the dynamic range type. */
export function formatDynamicRangeType(formats: readonly string[]): string | null {
  const parts = [...new Set(formats.flatMap((format) => format.split(/\s+/)))].filter(Boolean);
  if (parts.length === 0) return null;
  return parts.sort((a, b) => (a === "DV" ? -1 : b === "DV" ? 1 : 0)).join(" ");
}

/**
 * Quality as Radarr/Sonarr titles it: Sonarr names a remux "Bluray-1080p Remux", Radarr
 * "Remux-1080p". A donor-written title is kept as it is.
 */
export function qualityTitle(quality: string, library: "movie" | "episode"): string {
  const remux = /^Remux-(\d{3,4}p)$/.exec(quality);
  if (library === "episode" && remux) return `Bluray-${remux[1]} Remux`;
  const sonarrRemux = /^Bluray-(\d{3,4}p) Remux$/.exec(quality);
  if (library === "movie" && sonarrRemux) return `Remux-${sonarrRemux[1]}`;
  return quality;
}

/** Token values for the MediaInfo tokens; unknown parts are null (their spaces collapse). */
export function mediaInfoTokenValues(
  info: NamingMediaInfo | null | undefined,
  sourceName?: string | null
): Record<string, string | null> {
  const video = formatVideoCodec(info?.videoCodec ?? null, sourceName);
  const audio = formatAudioCodec(info?.audioCodec ?? null, info?.audioProfile);
  const simple = [video, audio].filter(Boolean).join(" ") || null;
  return {
    MediaInfoSimple: simple,
    MediaInfoVideoCodec: video,
    MediaInfoAudioCodec: audio,
    MediaInfoAudioChannels: formatAudioChannels(info?.audioChannels ?? null),
    MediaInfoVideoDynamicRange: info && info.hdrFormats.length > 0 ? "HDR" : null,
    MediaInfoVideoDynamicRangeType: formatDynamicRangeType(info?.hdrFormats ?? []),
  };
}
