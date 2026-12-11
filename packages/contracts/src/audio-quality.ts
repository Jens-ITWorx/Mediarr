export type AudioQualityTier = "lossless" | "lossy";
export type AudioQualityEvidence = AudioQualityTier | "unknown" | "none";

export const MUSIC_AUDIO_EXTENSIONS = Object.freeze([
  "flac",
  "mp3",
  "m4a",
  "aac",
  "ogg",
  "opus",
  "wav",
  "aiff",
  "alac",
  "ape",
  "wv",
]);
const audioExtensions = new Set(MUSIC_AUDIO_EXTENSIONS);
const losslessClaims = new Set(["flac", "wav", "aiff", "alac", "ape", "wv"]);
const losslessCodecs = new Set([
  "flac",
  "alac",
  "ape",
  "pcm_s8",
  "pcm_u8",
  "pcm_s16le",
  "pcm_s16be",
  "pcm_u16le",
  "pcm_u16be",
  "pcm_s24le",
  "pcm_s24be",
  "pcm_u24le",
  "pcm_u24be",
  "pcm_s32le",
  "pcm_s32be",
  "pcm_u32le",
  "pcm_u32be",
  "pcm_s64le",
  "pcm_s64be",
  "pcm_f32le",
  "pcm_f32be",
  "pcm_f64le",
  "pcm_f64be",
  "pcm_s8_planar",
  "pcm_s16le_planar",
  "pcm_s16be_planar",
  "pcm_s24le_planar",
  "pcm_s32le_planar",
]);
const lossyCodecs = new Set(["mp3", "aac", "opus", "vorbis", "pcm_alaw", "pcm_mulaw"]);
export const AUDIO_CODEC_NAMES: readonly string[] = Object.freeze([
  ...losslessCodecs,
  ...lossyCodecs,
]);

/** Search claims only. WAV/AIFF containers and hybrid WavPack never prove actual losslessness. */
export function musicAudioFormatClaimTier(extension: unknown): AudioQualityTier | "none" {
  if (typeof extension !== "string" || !audioExtensions.has(extension.toLowerCase())) return "none";
  return losslessClaims.has(extension.toLowerCase()) ? "lossless" : "lossy";
}

export function isMusicAudioExtension(extension: unknown): boolean {
  return musicAudioFormatClaimTier(extension) !== "none";
}

/** Explicit codec identities, not prefixes, file extensions or container names. */
export function audioCodecQualityTier(codec: unknown): AudioQualityTier | "unknown" {
  if (typeof codec !== "string") return "unknown";
  const name = codec.toLowerCase();
  if (losslessCodecs.has(name)) return "lossless";
  if (lossyCodecs.has(name)) return "lossy";
  return "unknown";
}

/** Every actual audio stream participates; an unknown sibling cannot borrow the first's quality. */
export function audioStreamQualityTier(codecs: readonly unknown[]): AudioQualityEvidence {
  if (!codecs.length) return "none";
  let tier: AudioQualityTier = "lossless";
  for (const codec of codecs) {
    const observed = audioCodecQualityTier(codec);
    if (observed === "unknown") return "unknown";
    if (observed === "lossy") tier = "lossy";
  }
  return tier;
}
