import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { audioCodecQualityTier } from "@mediarr/contracts";

/**
 * Audiobook Media Truth. The file is the evidence, never the extension. A dedicated ffprobe read
 * (`-show_chapters` + format tags + cover detection) yields the real container/codec, embedded
 * chapters, embedded tags and artwork — so a `.mp3` that is actually AAC, or an `.m4b` that is
 * really MP3, is caught, and chapters/tags come from the bytes rather than the filename. The runner
 * is injectable (tests use fixtures; production uses the container ffprobe).
 */

export interface AudiobookTags {
  title: string | null;
  author: string | null; // artist / author
  album: string | null; // book/album title
  albumArtist: string | null;
  narrator: string | null; // composer/narrator/reader tag
  track: number | null;
  trackTotal: number | null;
  disc: number | null;
  date: string | null;
  series: string | null;
  seriesPart: number | null;
}

export interface EmbeddedChapter {
  index: number;
  startSeconds: number;
  endSeconds: number | null;
  title: string | null;
}

export interface AudiobookProbe {
  formatName: string | null;
  /** measured container family (see {@link audioFamily}) — NOT derived from the extension */
  container: string;
  codec: string;
  audioStreams: AudiobookAudioStream[];
  durationSeconds: number | null;
  channels: number | null;
  language: string | null;
  bitrate: number | null;
  hasAudio: boolean;
  hasCover: boolean;
  tags: AudiobookTags;
  chapters: EmbeddedChapter[];
}

export interface AudiobookAudioStream {
  index: number | null;
  codec: string;
  container: string;
  durationSeconds: number | null;
  channels: number | null;
  language: string | null;
  bitrate: number | null;
}

export type AudioProbeRunner = (filePath: string, signal?: AbortSignal) => Promise<string>;

export const defaultAudioProbeRunner: AudioProbeRunner = async (filePath, signal) => {
  signal?.throwIfAborted();
  // SAFE: execFile with an argv array — no shell, so a hostile filename cannot inject a command.
  const { stdout } = await promisify(execFile)("ffprobe", [
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    "-show_chapters",
    filePath,
  ], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, ...(signal ? { signal } : {}) });
  signal?.throwIfAborted();
  return stdout;
};

/**
 * A coarse audio family used for capability + misleading-extension detection. Two files whose family
 * differs cannot be the same encoding regardless of what the extension claims.
 */
export function audioFamily(codec: string | null, formatName: string | null): string {
  const c = (codec ?? "").toLowerCase();
  const f = (formatName ?? "").toLowerCase();
  if (c === "mp3") return "mpeg-audio";
  if (c === "alac") return "alac";
  if (c === "aac" && (f.includes("mp4") || f.includes("m4a") || f.includes("mov")))
    return "mp4-aac";
  if (c === "aac") return "aac-adts";
  if (c === "opus") return "opus";
  if (c === "vorbis") return "vorbis";
  if (c === "flac") return "flac";
  if (c.startsWith("pcm")) return "pcm";
  return "unknown";
}

/** The family an extension advertises (the claim to verify against the file). */
export function familyFromExtension(ext: string): string {
  switch (ext.replace(/^\./, "").toLowerCase()) {
    case "mp3":
      return "mpeg-audio";
    case "m4a":
    case "m4b":
      return "mp4-aac"; // aac (m4b) or alac — both mp4-family; alac verified separately
    case "aac":
      return "aac-adts";
    case "opus":
      return "opus";
    case "ogg":
      return "vorbis";
    case "flac":
      return "flac";
    case "wav":
      return "pcm";
    default:
      return "unknown";
  }
}

/** Every actual stream participates; a known first stream cannot certify an unknown sibling. */
export function extensionMatchesTruth(ext: string, probe: AudiobookProbe): boolean {
  const claimed = familyFromExtension(ext);
  if (claimed === "unknown") return true; // no claim to contradict
  if (
    claimed === "mp4-aac" &&
    !probe.formatName?.split(",").some((name) => ["mov", "mp4", "m4a"].includes(name))
  )
    return false;
  return (
    probe.audioStreams.length > 0 &&
    probe.audioStreams.every(
      (stream) =>
        stream.container === claimed || (claimed === "mp4-aac" && stream.container === "alac")
    )
  );
}

const positive = (value: unknown): number | null => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

export async function probeAudiobookFile(
  filePath: string,
  runner: AudioProbeRunner = defaultAudioProbeRunner
): Promise<AudiobookProbe> {
  const output = await runner(filePath);
  if (typeof output !== "string" || Buffer.byteLength(output) > 1_048_576)
    throw new Error("Audiobook probe output exceeds the supported evidence bound");
  const raw = JSON.parse(output) as FfprobeOutput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid Audiobook probe output");
  const streams = raw.streams ?? [];
  if (
    !Array.isArray(streams) ||
    streams.length > 256 ||
    streams.some(
      (stream) =>
        !stream ||
        typeof stream !== "object" ||
        Array.isArray(stream) ||
        typeof stream.codec_type !== "string"
    )
  )
    throw new Error("Invalid or oversized Audiobook stream evidence");
  const audioStreams: AudiobookAudioStream[] = streams
    .filter((stream) => stream.codec_type === "audio")
    .map((stream) => {
      const codec =
        typeof stream.codec_name === "string" && stream.codec_name.length <= 64
          ? stream.codec_name.toLowerCase()
          : "unknown";
      return {
        index: Number.isSafeInteger(stream.index) && stream.index! >= 0 ? stream.index! : null,
        codec,
        container:
          audioCodecQualityTier(codec) === "unknown"
            ? "unknown"
            : audioFamily(codec, raw.format?.format_name ?? null),
        durationSeconds: positive(stream.duration),
        channels:
          Number.isSafeInteger(stream.channels) && stream.channels! > 0 && stream.channels! <= 256
            ? stream.channels!
            : null,
        language:
          typeof stream.tags?.language === "string" && stream.tags.language.length <= 128
            ? stream.tags.language
            : null,
        bitrate: positive(stream.bit_rate),
      };
    });
  const audio = audioStreams[0];
  const rawAudio = streams.find((stream) => stream.codec_type === "audio");
  const aggregateDuration = raw.format?.duration ?? rawAudio?.duration;
  const cover = streams.some(
    (s) =>
      s.codec_type === "video" &&
      (s.disposition?.attached_pic === 1 || /mjpeg|png|bmp/i.test(s.codec_name ?? ""))
  );
  const tags = raw.format?.tags ?? {};
  const codec = audio?.codec ?? "unknown";

  return {
    formatName:
      typeof raw.format?.format_name === "string" && raw.format.format_name.length <= 256
        ? raw.format.format_name
        : null,
    container: audio?.container ?? "unknown",
    codec,
    audioStreams,
    // Explicitly invalid container evidence must not turn into absence or borrow a valid stream.
    durationSeconds: aggregateDuration == null ? null : Number(aggregateDuration),
    channels: audio?.channels ?? null,
    language: audio?.language ?? null,
    bitrate: positive(raw.format?.bit_rate),
    hasAudio: audio != null,
    hasCover: cover,
    tags: parseTags(tags),
    chapters: (raw.chapters ?? []).map((ch, i) => ({
      index: i,
      startSeconds: ch.start_time != null ? Number(ch.start_time) : 0,
      endSeconds: ch.end_time != null ? Number(ch.end_time) : null,
      title: ch.tags?.title ?? null,
    })),
  };
}

function parseTags(tags: Record<string, string>): AudiobookTags {
  // Alias priority is explicit below, independent of ffprobe's object insertion order.
  const entries = Object.entries(tags).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const get = (...keys: string[]): string | null => {
    for (const key of keys) {
      const match = entries.find(
        ([name, value]) =>
          name.toLowerCase() === key && typeof value === "string" && value.trim().length > 0
      );
      if (match) return match[1];
    }
    return null;
  };
  const num = (v: string | null): number | null => {
    if (!v) return null;
    const n = Number(v.split("/")[0]);
    return Number.isFinite(n) ? n : null;
  };
  const trackRaw = get("track", "tracknumber", "track_number");
  const trackTotal =
    trackRaw && trackRaw.includes("/")
      ? num(trackRaw.split("/")[1] ?? null)
      : num(get("tracktotal", "totaltracks"));
  return {
    title: get("title"),
    author: get("artist", "author", "album_artist", "albumartist", "album artist"),
    album: get("album"),
    albumArtist: get("album_artist", "albumartist", "album artist"),
    narrator: get("composer", "narrator", "reader"),
    track: num(trackRaw),
    // Some tag writers serialize unknown (-1) as unsigned uint32, not a multipart count.
    trackTotal: trackTotal === 0xffffffff ? null : trackTotal,
    disc: num(get("disc", "discnumber")),
    date: get("date", "year", "originaldate"),
    series: get("series", "show", "grouping"),
    seriesPart: num(get("series-part", "part", "movement")),
  };
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    bit_rate?: string;
    tags?: Record<string, string>;
  };
  streams?: {
    index?: number;
    codec_type?: string;
    codec_name?: string;
    channels?: number;
    duration?: string;
    bit_rate?: string;
    tags?: { language?: string };
    disposition?: { attached_pic?: number };
  }[];
  chapters?: { start_time?: string; end_time?: string; tags?: { title?: string } }[];
}
