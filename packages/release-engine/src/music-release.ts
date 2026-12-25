import { AudioRenditionTargetSchema } from "@mediarr/contracts";
import type { DomainMatcher, DomainPolicyEvaluation } from "./decision.js";

/**
 * Music releases from torrent and Usenet indexers (Lidarr parity). A release title is a CLAIM about
 * the payload: the codec, bitrate and track count read here choose and rank candidates, but only the
 * journaled music import, which probes the actual audio streams, decides what is placed.
 */

/** Codec names follow `audioCodecQualityTier` (lowercase stream codec identities). */
export type MusicReleaseCodec = "flac" | "alac" | "ape" | "wavpack" | "pcm" | "mp3" | "aac" | "vorbis" | "opus";

export interface ParsedMusicRelease {
  /** Explicit codec claim, from the title or (when the title names none) the indexer category. */
  codec: MusicReleaseCodec | null;
  /** lossless/lossy claim; null when nothing in the title or category states it */
  tier: "lossless" | "lossy" | null;
  /** Constant bitrate in kbps, or a LAME VBR preset. */
  bitrate: { kind: "cbr"; kbps: number } | { kind: "vbr"; preset: "V0" | "V1" | "V2" | "VBR" } | null;
  bitDepth: 16 | 24 | 32 | null;
  sampleRateKhz: number | null;
  trackCount: number | null;
  year: number | null;
  /** a multi-album pack ("Discography", "Complete Albums") */
  discography: boolean;
  /** where the format claim came from */
  claimSource: "title" | "category" | null;
}

/** Newznab audio categories: Audio, MP3 and Lossless. */
export const MUSIC_INDEXER_CATEGORIES: readonly number[] = Object.freeze([3000, 3010, 3040]);
const CATEGORY_MP3 = 3010;
const CATEGORY_LOSSLESS = 3040;
/** Bounded like other title claims: a hostile feed title is never scanned without limit. */
const TITLE_LIMIT = 1024;

const tokenize = (title: string): string[] =>
  title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}.]+/u)
    .flatMap((token) => (/^\d+\.\d+$/.test(token) ? [token] : token.split(".")))
    .filter(Boolean);

/** Parses the music facts a release title claims. Categories are a weaker, fallback claim. */
export function parseMusicRelease(title: string, categories: readonly number[] = []): ParsedMusicRelease {
  const text = title.slice(0, TITLE_LIMIT);
  const lower = text.toLowerCase();
  const tokens = tokenize(text);
  const has = (...words: string[]) => words.some((word) => tokens.includes(word));
  let codec: MusicReleaseCodec | null = null;
  if (has("flac", "flac16", "flac24")) codec = "flac";
  else if (has("alac")) codec = "alac";
  else if (has("ape")) codec = "ape";
  else if (has("wv", "wavpack")) codec = "wavpack";
  else if (has("wav", "pcm", "aiff")) codec = "pcm";
  else if (has("mp3")) codec = "mp3";
  else if (has("aac", "m4a")) codec = "aac";
  else if (has("opus")) codec = "opus";
  else if (has("ogg", "vorbis")) codec = "vorbis";

  let bitrate: ParsedMusicRelease["bitrate"] = null;
  const vbr = /(?:^|[^a-z0-9])(v[012])(?:[^a-z0-9]|$)/i.exec(lower);
  const kbps =
    /(?:^|[^0-9])(32|48|64|96|112|128|160|192|224|256|320)\s*(?:kbps|kbit|kb\/s|k)(?:[^a-z0-9]|$)/i.exec(lower) ??
    /(?:mp3|aac|cbr)[\s._-]*(96|112|128|160|192|224|256|320)(?:[^0-9]|$)/i.exec(lower);
  if (kbps) bitrate = { kind: "cbr", kbps: Number(kbps[1]) };
  else if (vbr) bitrate = { kind: "vbr", preset: vbr[1]!.toUpperCase() as "V0" | "V1" | "V2" };
  else if (has("vbr")) bitrate = { kind: "vbr", preset: "VBR" };
  else if (codec === "mp3" || codec === "aac") {
    const bare = /(?:^|[^0-9])(128|192|256|320)(?:[^0-9]|$)/.exec(lower);
    if (bare) bitrate = { kind: "cbr", kbps: Number(bare[1]) };
  }
  // A bitrate or VBR preset alone is a lossy MP3 claim (scene convention).
  if (!codec && bitrate) codec = "mp3";

  let bitDepth: ParsedMusicRelease["bitDepth"] = null;
  let sampleRateKhz: number | null = null;
  const depth = /(?:^|[^0-9])(16|24|32)\s*-?\s*bits?(?:[^a-z]|$)/i.exec(lower);
  const pair = /(?:^|[^0-9])(16|24|32)\s*[-/]\s*(44\.1|44|48|88\.2|88|96|176\.4|176|192)(?:\s*k(?:hz)?)?(?:[^0-9]|$)/i.exec(lower);
  if (has("flac24")) bitDepth = 24;
  else if (has("flac16")) bitDepth = 16;
  if (depth) bitDepth = Number(depth[1]) as 16 | 24 | 32;
  if (pair) {
    bitDepth = Number(pair[1]) as 16 | 24 | 32;
    sampleRateKhz = Number(pair[2]);
  }
  const rate = /(?:^|[^0-9.])(44\.1|48|88\.2|96|176\.4|192)\s*khz/i.exec(lower);
  if (rate) sampleRateKhz = Number(rate[1]);

  let tier: ParsedMusicRelease["tier"] = codec ? (LOSSLESS_CODECS.has(codec) ? "lossless" : "lossy") : null;
  let claimSource: ParsedMusicRelease["claimSource"] = codec ? "title" : null;
  if (!tier && (has("lossless") || (bitDepth !== null && bitDepth >= 24))) {
    tier = "lossless";
    claimSource = "title";
  }
  if (!tier) {
    // A title that states no format: the indexer's own category is the remaining claim.
    if (categories.includes(CATEGORY_LOSSLESS)) {
      tier = "lossless";
      claimSource = "category";
    } else if (categories.includes(CATEGORY_MP3)) {
      tier = "lossy";
      codec = "mp3";
      claimSource = "category";
    }
  }

  const tracks = /(?:^|[^0-9])(\d{1,3})\s*(?:tracks?|trks?|songs)(?:[^a-z]|$)/i.exec(lower);
  const trackCount = tracks ? Number(tracks[1]) : null;
  const years = [...lower.matchAll(/(?:^|[^0-9])((?:19|20)\d{2})(?:[^0-9]|$)/g)]
    .map((match) => Number(match[1]))
    .filter((value) => value >= 1900 && value <= 2100);
  return {
    codec,
    tier,
    bitrate,
    bitDepth,
    sampleRateKhz,
    trackCount: trackCount !== null && trackCount > 0 ? trackCount : null,
    year: years[0] ?? null,
    discography: /(?:^|[^a-z])(discography|discografie|complete\s+(?:albums|discography|studio\s+albums))(?:[^a-z]|$)/i.test(lower),
    claimSource,
  };
}

const LOSSLESS_CODECS: ReadonlySet<MusicReleaseCodec> = new Set(["flac", "alac", "ape", "wavpack", "pcm"]);

/**
 * The stream codec a claimed codec names, for an exact rendition-target codec. WAV/AIFF (PCM of an
 * unstated width) and hybrid WavPack name no single stream codec, so they never satisfy one.
 */
function claimedStreamCodec(codec: MusicReleaseCodec | null): string | null {
  return codec === null || codec === "pcm" || codec === "wavpack" ? null : codec;
}

/**
 * Quality ladder (higher is better), Lidarr-shaped: lossy below 192 kbps < MP3-192/V2 <
 * MP3-256 / Ogg / Opus < MP3-320/V0 < lossless < 24-bit lossless. Unknown is 0.
 */
export function musicReleaseQualityRank(parsed: ParsedMusicRelease): number {
  if (parsed.tier === "lossless") return parsed.bitDepth !== null && parsed.bitDepth >= 24 ? 6 : 5;
  if (parsed.tier !== "lossy") return 0;
  if (parsed.codec === "opus" || parsed.codec === "vorbis") return 3;
  const bitrate = parsed.bitrate;
  if (!bitrate) return 2;
  if (bitrate.kind === "vbr") return bitrate.preset === "V0" ? 4 : bitrate.preset === "V1" ? 3 : 2;
  if (bitrate.kbps >= 320) return 4;
  if (bitrate.kbps >= 256) return 3;
  if (bitrate.kbps >= 192) return 2;
  return 1;
}

export function musicReleaseQualityLabel(parsed: ParsedMusicRelease): string {
  if (parsed.tier === null) return "Unknown";
  const codec = parsed.codec ? parsed.codec.toUpperCase() : parsed.tier === "lossless" ? "Lossless" : "Lossy";
  if (parsed.tier === "lossless") return parsed.bitDepth ? `${codec} ${parsed.bitDepth}-bit` : codec;
  if (!parsed.bitrate) return codec;
  return parsed.bitrate.kind === "cbr" ? `${codec} ${parsed.bitrate.kbps}` : `${codec} ${parsed.bitrate.preset}`;
}

export interface MusicAlbumReleaseTarget {
  artist: string;
  album: string;
  year?: number | null;
  /** tracks of the chosen edition; a release that states fewer is an incomplete album */
  trackCount?: number | null;
  /** the music quality policy floor (Soulseek and indexers share it) */
  minFormatTier: "lossless" | "lossy";
  /** explicit rendition goal of the music quality policy, when one is set */
  renditionTarget?: unknown;
}

const normalizePhrase = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’‘`]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function occurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  const padded = ` ${haystack} `;
  const word = ` ${needle} `;
  for (;;) {
    const at = padded.indexOf(word, from);
    if (at < 0) return count;
    count++;
    from = at + word.length - 1;
  }
}

/**
 * Identity and policy semantics for one wanted album. The artist and the album title must both be
 * present as whole phrases (a self-titled album needs both occurrences); a discography pack or a
 * release that states fewer tracks than the edition holds is refused. The domain policy applies the
 * music quality policy (minimum tier, explicit rendition codec) and ranks by the music ladder.
 */
export function createMusicAlbumMatcher(input: MusicAlbumReleaseTarget): DomainMatcher {
  const artist = normalizePhrase(input.artist);
  const artistVariants = [artist, artist.startsWith("the ") ? artist.slice(4) : ""].filter(Boolean);
  const album = normalizePhrase(input.album);
  return {
    nonVideo: true,
    matchIdentity(_parsed, rawTitle) {
      const title = normalizePhrase(rawTitle.slice(0, TITLE_LIMIT));
      const music = parseMusicRelease(rawTitle);
      const evidence = {
        music: {
          quality: musicReleaseQualityLabel(music),
          tier: music.tier,
          trackCount: music.trackCount,
          year: music.year,
        },
      };
      if (!artist || !album) return { ok: false, reason: "music album identity is incomplete", evidence };
      if (music.discography)
        return { ok: false, reason: "release is a discography pack, not this album", evidence };
      const artistHit = artistVariants.some((variant) => occurrences(title, variant) > 0);
      if (!artistHit) return { ok: false, reason: `artist "${input.artist}" is not in the release title`, evidence };
      // A self-titled album ("Weezer - Weezer") needs the name twice: once for each identity.
      const albumHits = occurrences(title, album);
      if (albumHits < (artistVariants.includes(album) ? 2 : 1))
        return { ok: false, reason: `album "${input.album}" is not in the release title`, evidence };
      if (
        input.trackCount != null &&
        input.trackCount > 0 &&
        music.trackCount !== null &&
        music.trackCount < input.trackCount
      )
        return {
          ok: false,
          reason: `release states ${music.trackCount} tracks; the album has ${input.trackCount}`,
          evidence,
        };
      return { ok: true, evidence };
    },
    evaluateDomainPolicy(group, target): DomainPolicyEvaluation {
      const rejections: string[] = [];
      const result: DomainPolicyEvaluation = {
        domain: "music",
        rejections,
        qualityRank: 0,
        revisionRank: 0,
        sizeEvaluation: { rejections: [], preference: 0 },
      };
      if (target.domain !== "music") {
        rejections.push("Music policy requires a music target");
        return result;
      }
      const categories = [...new Set(group.sources.flatMap((source) => source.categories ?? []))];
      const parsed = parseMusicRelease(group.title, categories);
      result.qualityRank = musicReleaseQualityRank(parsed);
      result.evidence = {
        musicQuality: {
          label: musicReleaseQualityLabel(parsed),
          tier: parsed.tier,
          codec: parsed.codec,
          claimSource: parsed.claimSource,
          minFormatTier: input.minFormatTier,
        },
      };
      if (parsed.tier === null) {
        rejections.push("Music format claim is unknown; the title and category state no codec");
        return result;
      }
      if (input.minFormatTier === "lossless" && parsed.tier !== "lossless")
        rejections.push("Release is lossy; the music quality policy requires lossless");
      if (input.renditionTarget !== undefined && input.renditionTarget !== null) {
        const goal = AudioRenditionTargetSchema.safeParse(input.renditionTarget);
        if (!goal.success) rejections.push("Music rendition target is invalid; review the quality policy");
        else if (goal.data.tier !== parsed.tier)
          rejections.push(`Release is ${parsed.tier}; the music rendition target is ${goal.data.tier}`);
        else if (goal.data.codec && claimedStreamCodec(parsed.codec) !== goal.data.codec)
          rejections.push(
            parsed.codec
              ? `Release codec ${parsed.codec} does not match the music rendition target ${goal.data.codec}`
              : `Release codec is unknown; the music rendition target needs ${goal.data.codec}`
          );
      }
      return result;
    },
  };
}
