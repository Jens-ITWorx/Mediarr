import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

export const MUSIC_AUDIO_PROBE_LIMIT = 1024 * 1024;
export type MusicAudioProbeRunner = (filePath: string, signal?: AbortSignal) => Promise<string>;

const label = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const tag = z
  .string()
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
const inspectedTags = new Set([
  "title",
  "artist",
  "author",
  "album_artist",
  "albumartist",
  "album artist",
  "album",
  "date",
  "year",
  "originaldate",
  "track",
  "tracknumber",
  "track_number",
  "tracktotal",
  "totaltracks",
  "disc",
  "discnumber",
]);
const tags = z
  .record(label, z.string())
  .refine((value) => Object.keys(value).length <= 256)
  .superRefine((value, context) => {
    for (const [key, text] of Object.entries(value)) {
      if (inspectedTags.has(key.toLowerCase()) && !tag.safeParse(text).success)
        context.addIssue({ code: "custom", message: "Invalid inspected audio tag", path: [key] });
    }
  });
const numeric = (maximum: number, integer = false) =>
  z
    .union([
      z.number(),
      z
        .string()
        .max(32)
        .regex(/^\d+(?:\.\d+)?$/)
        .transform(Number),
    ])
    .pipe(integer ? z.number().int().min(0).max(maximum) : z.number().min(0).max(maximum));
const optionalNumber = (maximum: number, integer = false) =>
  numeric(maximum, integer)
    .nullish()
    .transform((value) => value ?? null);
const stream = z.object({
  codec_type: z.enum(["audio", "video"]),
  codec_name: label,
  duration: optionalNumber(31_536_000),
  channels: optionalNumber(64, true),
  sample_rate: optionalNumber(1_536_000, true),
  bits_per_raw_sample: optionalNumber(64, true),
  bits_per_sample: optionalNumber(64, true),
  tags: tags.optional(),
  disposition: z.object({ attached_pic: z.number().int().min(0).max(1).optional() }).optional(),
});
const answer = z.object({
  format: z
    .object({
      format_name: label.optional(),
      duration: optionalNumber(31_536_000),
      bit_rate: optionalNumber(10_000_000_000, true),
      tags: tags.optional(),
    })
    .optional(),
  streams: z.array(stream).min(1).max(64),
});

export const musicAudioTechnicalSchema = z
  .object({
    container: label.nullable(),
    codec: label,
    durationSeconds: z.number().min(0).max(31_536_000).nullable(),
    bitrate: z.number().int().min(1).max(10_000_000_000).nullable(),
    channels: z.number().int().min(1).max(64).nullable(),
    sampleRate: z.number().int().min(1).max(1_536_000).nullable(),
    bitsPerSample: z.number().int().min(1).max(64).nullable(),
  })
  .strict();
export type MusicAudioTechnical = z.infer<typeof musicAudioTechnicalSchema>;

/** Read-only argv invocation, bounded output/time and native subprocess cancellation. */
export const defaultMusicAudioProbeRunner: MusicAudioProbeRunner = async (filePath, signal) => {
  signal?.throwIfAborted();
  const { stdout } = await promisify(execFile)(
    "ffprobe",
    // Exclude network and playlist/multi-input demuxers before parsing media headers.
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "flac,mp3,mov,ogg,wav,aiff,aac,wv,ape,asf",
      "-max_streams",
      "64",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ],
    {
      encoding: "utf8",
      maxBuffer: MUSIC_AUDIO_PROBE_LIMIT,
      timeout: 60_000,
      ...(signal ? { signal } : {}),
    }
  );
  return stdout;
};

export async function probeMusicAudio(
  filePath: string,
  runner: MusicAudioProbeRunner = defaultMusicAudioProbeRunner,
  signal?: AbortSignal
): Promise<{
  raw: string;
  formatTags: Record<string, string>;
  streamTags: Record<string, string>;
  technical: MusicAudioTechnical;
}> {
  signal?.throwIfAborted();
  const raw = await runner(filePath, signal);
  signal?.throwIfAborted();
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MUSIC_AUDIO_PROBE_LIMIT)
    throw new Error("Music audio probe exceeds the evidence limit");
  const parsed = answer.parse(JSON.parse(raw));
  const audio = parsed.streams.filter((item) => item.codec_type === "audio");
  if (
    audio.length !== 1 ||
    parsed.streams.some(
      (item) => item.codec_type === "video" && item.disposition?.attached_pic !== 1
    )
  )
    throw new Error("Music audio stream identity is ambiguous");
  const selected = audio[0]!;
  const positive = (value: number | null | undefined) => (value && value > 0 ? value : null);
  return {
    raw,
    formatTags: parsed.format?.tags ?? {},
    streamTags: selected.tags ?? {},
    technical: musicAudioTechnicalSchema.parse({
      container: parsed.format?.format_name?.split(",")[0] ?? null,
      codec: selected.codec_name,
      durationSeconds: parsed.format?.duration ?? selected.duration,
      bitrate: positive(parsed.format?.bit_rate),
      channels: positive(selected.channels),
      sampleRate: positive(selected.sample_rate),
      bitsPerSample: positive(selected.bits_per_raw_sample) ?? positive(selected.bits_per_sample),
    }),
  };
}
