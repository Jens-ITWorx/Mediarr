import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { quickHash, statIdentity, type StatIdentity } from "./fsops.js";
import { readEmbeddedAudioMetadata, type EmbeddedAudioMetadata } from "./embedded-audio-metadata.js";
export type { EmbeddedAudioMetadata } from "./embedded-audio-metadata.js";

/**
 * Media Truth engine: release names are claims; files are evidence. ffprobe is invoked through
 * an injectable runner (tests use fixtures; production uses the bundled/container ffprobe).
 */

export interface TechnicalMediaInfo {
  /** Optional exact embedded observation; generic video probes do not request chapter output. */
  embeddedAudioMetadata?: EmbeddedAudioMetadata;
  embeddedAudioMetadataStatus?: "recorded" | "unsupported";
  container: string | null;
  durationSeconds: number | null;
  video: {
    codec: string | null;
    width: number | null;
    height: number | null;
    hdrFormats: string[];
    bitDepth: number | null;
    /** FS040: Dolby Vision profile from the DOVI configuration record; absent in older analyses */
    dvProfile?: number | null;
  } | null;
  audio: {
    codec: string;
    channels: number | null;
    language: string | null;
    /** ffprobe profile (e.g. "DTS-HD MA", "Dolby TrueHD + Dolby Atmos"); absent in older analyses */
    profile?: string;
    /** Reported audio stream bits/s; never container bitrate. Absent on older/unreported streams. */
    bitrate?: number;
  }[];
  subtitles: {
    language: string | null;
    forced: boolean;
    hearingImpaired: boolean;
    /** ffprobe codec name (subrip, ass, hdmv_pgs_subtitle, dvd_subtitle, …); absent in older analyses */
    codec?: string | null;
  }[];
  bitrate: number | null;
  analyzedAt: string;
}

export type FfprobeRunner = (filePath: string, signal?: AbortSignal) => Promise<string>;

export const defaultFfprobeRunner: FfprobeRunner = async (filePath, signal) => {
  signal?.throwIfAborted();
  const { stdout } = await promisify(execFile)("ffprobe", [
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filePath,
  ], { timeout: 30_000, ...(signal ? { signal } : {}) });
  signal?.throwIfAborted();
  return stdout;
};

export type MediaIntegrityStatus = "healthy" | "corrupt" | "unavailable";

/** Positive native identification only; this does not by itself establish corruption. */
export interface VerifiedAudioIdentity {
  container: string;
  codec: string;
}

export function isVerifiedAudioIdentity(value: unknown): value is VerifiedAudioIdentity {
  if (!value || typeof value !== "object") return false;
  const audio = value as Partial<VerifiedAudioIdentity>;
  return (
    typeof audio.container === "string" &&
    audio.container.length <= 160 &&
    /^[a-z0-9_]+(?:,[a-z0-9_]+)*$/.test(audio.container) &&
    !audio.container.split(",").includes("unknown") &&
    typeof audio.codec === "string" &&
    audio.codec.length <= 64 &&
    /^[a-z0-9_]+$/.test(audio.codec) &&
    audio.codec !== "unknown"
  );
}

/** Mixed, attached-picture and multiple-audio streams remain review work. */
export function verifiedSingleAudioFromProbe(value: unknown): VerifiedAudioIdentity | null {
  if (!value || typeof value !== "object") return null;
  const probe = value as { format?: { format_name?: unknown }; streams?: unknown };
  if (!Array.isArray(probe.streams) || probe.streams.length !== 1) return null;
  const stream = probe.streams[0] as { codec_type?: unknown; codec_name?: unknown } | null;
  if (!stream || stream.codec_type !== "audio") return null;
  const identity = { container: probe.format?.format_name, codec: stream.codec_name };
  return isVerifiedAudioIdentity(identity) ? identity : null;
}

export interface AudioFingerprintEvidence {
  status: "available" | "not_applicable" | "unavailable";
  algorithm: "pcm-s16le-mono-16000-sha256";
  value: string | null;
  diagnostics: string[];
}

export interface MediaIntegrityEvidence {
  status: MediaIntegrityStatus;
  corruptionChecked: boolean;
  diagnostics: string[];
  audioFingerprint: AudioFingerprintEvidence;
  checkedAt: string;
  contentProtection?: "clear" | "encrypted" | "unknown";
  corruptionOutcome?: "ffmpeg-frame-errors-v1";
  verifiedAudio?: VerifiedAudioIdentity;
}

export interface MediaCorruptionResult {
  ok: boolean;
  contentProtection?: "clear" | "encrypted" | "unknown";
  /** Explicit trusted runner evidence; legacy false is unknown, never corruption authority. */
  failureKind?: "decode_frame_errors" | "unknown";
  /** Native parser rejection is diagnostic only; it never grants full-decode repair authority. */
  probeFailure?: "invalid_data";
  verifiedAudio?: VerifiedAudioIdentity;
  diagnostics?: string[];
}

export type MediaCorruptionRunner = (
  filePath: string,
  signal?: AbortSignal
) => Promise<MediaCorruptionResult>;
export type AudioFingerprintRunner = (
  filePath: string,
  signal?: AbortSignal
) => Promise<string | null>;

const FFMPEG_MAX_BUFFER = 1024 * 1024;
const FULL_DECODE_TIMEOUT_MS = 30 * 60 * 1000;
const AUDIO_FINGERPRINT_TIMEOUT_MS = 15 * 60 * 1000;
const AUDIO_FINGERPRINT_ALGORITHM = "pcm-s16le-mono-16000-sha256" as const;

/** Structured native outcome. Never coerce signed/unsigned Windows statuses or parse diagnostics. */
export function isConclusiveDecodeFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; killed?: unknown; signal?: unknown; name?: unknown };
  return e.code === 69 && e.killed !== true && !e.signal && e.name !== "AbortError";
}

/** AVERROR_INVALIDDATA from ffprobe JSON; never infer corruption from stderr or operational exit. */
function invalidProbeData(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    name?: unknown;
    stdout?: unknown;
  };
  if (
    e.code !== 1 ||
    e.killed === true ||
    e.signal ||
    e.name === "AbortError" ||
    typeof e.stdout !== "string"
  )
    return false;
  try {
    const result = JSON.parse(e.stdout) as { error?: { code?: unknown } } | null;
    return result?.error?.code === -1094995529;
  } catch {
    return false;
  }
}

/** Inspect every packet, including encryption introduced after a clear lead. No packet payloads
 * or user tags are printed. Missing, malformed, interrupted or oversized output stays unknown. */
async function inspectContentProtection(
  filePath: string,
  signal?: AbortSignal
): Promise<"clear" | "encrypted" | "unknown"> {
  signal?.throwIfAborted();
  const streams = new Map<string, { index?: number; type?: string; packets?: number }>();
  let invalid = false;
  let encrypted = false;
  const consume = (line: string) => {
    if (!line || invalid) return;
    const entry = /^([^=]+)=(.*)$/.exec(line);
    if (!entry) {
      invalid = true;
      return;
    }
    const [, rawKey, raw] = entry;
    // MPEG-TS repeats its streams under program sections; apply the same structural checks.
    const key = rawKey!.replace(/^programs\.program\.\d+\./, "");
    let value: unknown;
    try {
      value = JSON.parse(raw!);
    } catch {
      invalid = true;
      return;
    }
    if (
      /^(?:packets\.packet\.\d+|streams\.stream\.\d+)\.side_data_list\.side_data\.\d+\.side_data_type$/.test(
        key!
      )
    ) {
      if (typeof value !== "string") invalid = true;
      else if (/encryption/i.test(value)) encrypted = true;
      return;
    }
    const field = /^streams\.stream\.(\d+)\.(index|codec_type|nb_read_packets)$/.exec(key!);
    if (!field || Number(field[1]) >= 128) {
      invalid = true;
      return;
    }
    const stream = streams.get(field[1]!) ?? {};
    if (field[2] === "index" && Number.isSafeInteger(value) && Number(value) >= 0)
      stream.index = Number(value);
    else if (field[2] === "codec_type" && typeof value === "string") stream.type = value;
    else if (
      field[2] === "nb_read_packets" &&
      typeof value === "string" &&
      /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value))
    )
      stream.packets = Number(value);
    else if (field[2] === "nb_read_packets" && value === "N/A") {
      // Chapter/data tracks can legitimately have no packet count. AV streams still require
      // a positive count below; an uncounted audio/video stream cannot attest clear content.
      delete stream.packets;
    } else invalid = true;
    streams.set(field[1]!, stream);
  };
  // Side-data-heavy formats can print millions of small records. Consume all of them while
  // retaining only a bounded line and stream summary, never a whole-file output buffer.
  const completed = await new Promise<boolean>((resolve) => {
    const child = spawn(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_streams",
        "-show_packets",
        "-count_packets",
        "-show_entries",
        "packet=:packet_tags=:packet_side_data=side_data_type:stream=index,codec_type,nb_read_packets:stream_disposition=:stream_tags=:stream_side_data=side_data_type",
        "-of",
        "flat",
        filePath,
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: FULL_DECODE_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      }
    );
    let pending = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (invalid) return;
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length > 4096) {
          invalid = true;
          break;
        }
        consume(line.replace(/\r$/, ""));
      }
      if (pending.length > 4096) {
        invalid = true;
        pending = "";
      }
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => {
      consume(pending.replace(/\r$/, ""));
      resolve(code === 0);
    });
  });
  signal?.throwIfAborted();
  if (encrypted) return "encrypted";
  const av = [...streams.values()].filter(
    (stream) => stream.type === "audio" || stream.type === "video"
  );
  return completed &&
    !invalid &&
    av.length > 0 &&
    av.every(
      (stream) => stream.index !== undefined && stream.packets !== undefined && stream.packets > 0
    )
    ? "clear"
    : "unknown";
}

/** Full strict decode; positive media probe and native frame-failure status are both required. */
export const defaultMediaCorruptionRunner: MediaCorruptionRunner = async (filePath, signal) => {
  let verifiedAudio: MediaCorruptionResult["verifiedAudio"];
  try {
    const probe = await promisify(execFile)(
      "ffprobe",
      ["-v", "error", "-show_format", "-show_streams", "-show_error", "-of", "json", filePath],
      {
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: FFMPEG_MAX_BUFFER,
        ...(signal ? { signal } : {}),
      }
    );
    signal?.throwIfAborted();
    const parsed = JSON.parse(probe.stdout) as {
      format?: { format_name?: string };
      streams?: { codec_type?: string; codec_name?: string }[];
    };
    const streams = parsed.streams;
    if (
      !Array.isArray(streams) ||
      !streams.some(
        (s) =>
          ["audio", "video"].includes(s.codec_type ?? "") &&
          s.codec_name &&
          s.codec_name !== "unknown"
      )
    )
      return {
        ok: false,
        failureKind: "unknown",
        diagnostics: ["No positively identified audio/video stream"],
      };
    verifiedAudio = verifiedSingleAudioFromProbe(parsed) ?? undefined;
  } catch (error) {
    signal?.throwIfAborted();
    return {
      ok: false,
      failureKind: "unknown",
      ...(invalidProbeData(error) ? { probeFailure: "invalid_data" as const } : {}),
      diagnostics: boundedDiagnostics(errorText(error)),
    };
  }
  const contentProtection = await inspectContentProtection(filePath, signal);
  if (contentProtection !== "clear")
    return {
      ok: false,
      failureKind: "unknown",
      contentProtection,
      diagnostics: ["Content protection is encrypted or could not be established"],
    };
  try {
    const decoded = await promisify(execFile)(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-max_error_rate",
        "0",
        "-err_detect",
        "crccheck+explode",
        "-i",
        filePath,
        "-map",
        "0:v?",
        "-map",
        "0:a?",
        "-f",
        "null",
        "-",
      ],
      {
        encoding: "utf8",
        timeout: FULL_DECODE_TIMEOUT_MS,
        maxBuffer: FFMPEG_MAX_BUFFER,
        ...(signal ? { signal } : {}),
      }
    );
    // FFmpeg 6.1 can return zero after partial decoder errors (integer error-rate division).
    // Error-level output therefore prevents a healthy claim, but never grants corruption repair.
    // Do not classify by diagnostic text or persist potentially private native paths here.
    if (decoded.stderr.trim())
      return {
        ok: false,
        failureKind: "unknown",
        contentProtection,
        diagnostics: ["Full decode emitted error-level diagnostics without a conclusive native failure status"],
      };
    return {
      ok: true,
      contentProtection,
      ...(verifiedAudio ? { verifiedAudio } : {}),
      diagnostics: [],
    };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      ok: false,
      failureKind: isConclusiveDecodeFailure(error) ? "decode_frame_errors" : "unknown",
      contentProtection,
      ...(verifiedAudio ? { verifiedAudio } : {}),
      diagnostics: boundedDiagnostics(errorText(error)),
    };
  }
};

/** Exact decoded-audio identity, not a perceptual/transcode-equivalence claim. */
export const defaultAudioFingerprintRunner: AudioFingerprintRunner = async (filePath, signal) => {
  const { stdout } = await promisify(execFile)(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      "-f",
      "hash",
      "-hash",
      "sha256",
      "-",
    ],
    {
      encoding: "utf8",
      timeout: AUDIO_FINGERPRINT_TIMEOUT_MS,
      maxBuffer: FFMPEG_MAX_BUFFER,
      ...(signal ? { signal } : {}),
    }
  );
  return stdout;
};

export async function inspectMediaIntegrity(
  filePath: string,
  options: {
    hasAudio: boolean;
    corruptionRunner?: MediaCorruptionRunner;
    audioFingerprintRunner?: AudioFingerprintRunner;
    signal?: AbortSignal;
  }
): Promise<MediaIntegrityEvidence> {
  options.signal?.throwIfAborted();
  const checkedAt = new Date().toISOString();
  let corruption: MediaCorruptionResult;
  try {
    corruption = await (options.corruptionRunner ?? defaultMediaCorruptionRunner)(
      filePath,
      options.signal
    );
    options.signal?.throwIfAborted();
  } catch (error) {
    options.signal?.throwIfAborted();
    const diagnostics = boundedDiagnostics(errorText(error));
    return {
      status: "unavailable",
      corruptionChecked: false,
      diagnostics,
      audioFingerprint: {
        status: options.hasAudio ? "unavailable" : "not_applicable",
        algorithm: AUDIO_FINGERPRINT_ALGORITHM,
        value: null,
        diagnostics: options.hasAudio
          ? ["fingerprint skipped because corruption diagnostics were unavailable"]
          : [],
      },
      checkedAt,
    };
  }

  const corruptionDiagnostics = boundedDiagnostics((corruption.diagnostics ?? []).join("\n"));
  if (!corruption.ok) {
    const conclusive =
      corruption.failureKind === "decode_frame_errors" && corruption.contentProtection === "clear";
    // An audio-bearing input rejected by the native container parser remains a corruption
    // diagnostic. Only the separate positive-probe/full-decode protocol authorizes repair.
    const rejectedKnownAudio = options.hasAudio && corruption.probeFailure === "invalid_data";
    return {
      status: conclusive || rejectedKnownAudio ? "corrupt" : "unavailable",
      corruptionChecked: conclusive || rejectedKnownAudio,
      ...(corruption.contentProtection ? { contentProtection: corruption.contentProtection } : {}),
      ...(conclusive ? { corruptionOutcome: "ffmpeg-frame-errors-v1" as const } : {}),
      ...(conclusive && corruption.verifiedAudio
        ? { verifiedAudio: corruption.verifiedAudio }
        : {}),
      diagnostics:
        corruptionDiagnostics.length > 0 ? corruptionDiagnostics : ["ffmpeg full decode failed"],
      audioFingerprint: {
        status: options.hasAudio ? "unavailable" : "not_applicable",
        algorithm: AUDIO_FINGERPRINT_ALGORITHM,
        value: null,
        diagnostics: options.hasAudio ? ["fingerprint skipped because full decode failed"] : [],
      },
      checkedAt,
    };
  }

  if (!options.hasAudio) {
    return {
      status: "healthy",
      corruptionChecked: true,
      diagnostics: [],
      audioFingerprint: {
        status: "not_applicable",
        algorithm: AUDIO_FINGERPRINT_ALGORITHM,
        value: null,
        diagnostics: [],
      },
      checkedAt,
    };
  }

  try {
    const raw = await (options.audioFingerprintRunner ?? defaultAudioFingerprintRunner)(
      filePath,
      options.signal
    );
    options.signal?.throwIfAborted();
    const match = raw?.trim().match(/^SHA256=([a-f0-9]{64})$/i);
    if (!match) {
      return {
        status: "unavailable",
        corruptionChecked: true,
        diagnostics: [],
        audioFingerprint: {
          status: "unavailable",
          algorithm: AUDIO_FINGERPRINT_ALGORITHM,
          value: null,
          diagnostics: ["ffmpeg returned no valid SHA-256 audio fingerprint"],
        },
        checkedAt,
      };
    }
    return {
      status: "healthy",
      corruptionChecked: true,
      diagnostics: [],
      audioFingerprint: {
        status: "available",
        algorithm: AUDIO_FINGERPRINT_ALGORITHM,
        value: match[1]!.toLowerCase(),
        diagnostics: [],
      },
      checkedAt,
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    return {
      status: "unavailable",
      corruptionChecked: true,
      diagnostics: [],
      audioFingerprint: {
        status: "unavailable",
        algorithm: AUDIO_FINGERPRINT_ALGORITHM,
        value: null,
        diagnostics: boundedDiagnostics(errorText(error)),
      },
      checkedAt,
    };
  }
}

function errorText(error: unknown): string {
  if (typeof error === "object" && error != null && "stderr" in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr;
  }
  return error instanceof Error ? error.message : String(error);
}

function boundedDiagnostics(input: string): string[] {
  return input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8)
    .map((line) => line.slice(0, 300));
}

export interface MediaIntegritySourceSnapshot extends StatIdentity {
  quickHash: string;
}

export interface DurableMediaIntegrityEvidence {
  schemaVersion: 1;
  contractVersion: "media-integrity-v1" | "media-integrity-v2";
  /** Lets old corrupt records gain positive audio identification once, without repeated decodes. */
  audioIdentificationVersion?: 1;
  /** Successful decodes must also have no error-level native diagnostics. */
  decodeDiagnosticsVersion?: 1;
  capturedAt: string;
  source: MediaIntegritySourceSnapshot;
  tool: {
    name: "ffmpeg";
    status: "available" | "unavailable";
    version: string | null;
  };
  evidence: MediaIntegrityEvidence;
}

export type MediaToolVersionRunner = (signal?: AbortSignal) => Promise<string>;

export const defaultMediaToolVersionRunner: MediaToolVersionRunner = async (signal) => {
  const { stdout } = await promisify(execFile)("ffmpeg", ["-version"], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 64 * 1024,
    ...(signal ? { signal } : {}),
  });
  return stdout.split(/\r?\n/, 1)[0]?.slice(0, 160) ?? "";
};

/** Same device, inode, size, mtime and quick content hash. */
export function sameIntegritySource(
  a: MediaIntegritySourceSnapshot,
  b: MediaIntegritySourceSnapshot
): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.inode === b.inode &&
    a.sizeBytes === b.sizeBytes &&
    a.mtime === b.mtime &&
    a.quickHash === b.quickHash
  );
}

/**
 * Capture a cheap identity/content snapshot while fencing changes that happen during the hash.
 * This is intentionally O(1) in media size: quickHash reads at most 128 KiB plus the size.
 */
export async function mediaIntegritySourceSnapshot(
  filePath: string
): Promise<MediaIntegritySourceSnapshot> {
  const before = await statIdentity(filePath);
  const content = await quickHash(filePath);
  const after = await statIdentity(filePath);
  const beforeSnapshot = { ...before, quickHash: content };
  const afterSnapshot = { ...after, quickHash: content };
  if (!sameIntegritySource(beforeSnapshot, afterSnapshot)) {
    throw new Error(`media source changed while its integrity snapshot was captured: ${filePath}`);
  }
  return afterSnapshot;
}

export function isDurableMediaIntegrityEvidence(
  value: unknown
): value is DurableMediaIntegrityEvidence {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<DurableMediaIntegrityEvidence>;
  const source = record.source as Partial<MediaIntegritySourceSnapshot> | undefined;
  const evidence = record.evidence as Partial<MediaIntegrityEvidence> | undefined;
  return (
    record.schemaVersion === 1 &&
    (record.contractVersion === "media-integrity-v1" ||
      record.contractVersion === "media-integrity-v2") &&
    typeof record.capturedAt === "string" &&
    record.tool?.name === "ffmpeg" &&
    (record.tool.status === "available" || record.tool.status === "unavailable") &&
    !!source &&
    typeof source.deviceId === "string" &&
    typeof source.inode === "string" &&
    typeof source.sizeBytes === "number" &&
    typeof source.mtime === "string" &&
    typeof source.quickHash === "string" &&
    !!evidence &&
    (evidence.status === "healthy" ||
      evidence.status === "corrupt" ||
      evidence.status === "unavailable")
  );
}

export function isMediaIntegrityEvidenceFresh(
  record: unknown,
  current: MediaIntegritySourceSnapshot
): record is DurableMediaIntegrityEvidence {
  return isDurableMediaIntegrityEvidence(record) && sameIntegritySource(record.source, current);
}

/** Transient tool failures retry after a bounded cooldown, even when media bytes are unchanged. */
export function canReuseMediaIntegrityEvidence(
  record: unknown,
  current: MediaIntegritySourceSnapshot,
  now = Date.now()
): boolean {
  if (!isMediaIntegrityEvidenceFresh(record, current)) return false;
  // Old successful decodes did not enable strict CRC/frame-error detection either.
  if (record.contractVersion !== "media-integrity-v2") return false;
  if (record.evidence.status === "healthy" && record.decodeDiagnosticsVersion !== 1) return false;
  if (
    record.evidence.status === "corrupt" &&
    (record.evidence.corruptionOutcome !== "ffmpeg-frame-errors-v1" ||
      record.evidence.contentProtection !== "clear")
  )
    return false;
  if (
    record.evidence.status === "corrupt" &&
    !isVerifiedAudioIdentity(record.evidence.verifiedAudio) &&
    record.audioIdentificationVersion !== 1
  )
    return false;
  if (record.evidence.status !== "unavailable") return true;
  const capturedAt = Date.parse(record.capturedAt);
  return Number.isFinite(capturedAt) && now >= capturedAt && now - capturedAt < 60 * 60 * 1000;
}

/**
 * Run diagnostics against one stable source snapshot. A changed source returns no record, so callers
 * cannot persist evidence produced from mixed file identities or content states.
 */
export async function captureDurableMediaIntegrityEvidence(
  filePath: string,
  options: {
    hasAudio: boolean;
    corruptionRunner?: MediaCorruptionRunner;
    audioFingerprintRunner?: AudioFingerprintRunner;
    toolVersionRunner?: MediaToolVersionRunner;
    signal?: AbortSignal;
  }
): Promise<
  | { status: "captured"; record: DurableMediaIntegrityEvidence }
  | { status: "source_changed"; record: null }
> {
  options.signal?.throwIfAborted();
  const before = await mediaIntegritySourceSnapshot(filePath);
  let toolVersion: string | null = null;
  try {
    const version = await (options.toolVersionRunner ?? defaultMediaToolVersionRunner)(
      options.signal
    );
    options.signal?.throwIfAborted();
    toolVersion = version.trim() || null;
  } catch {
    options.signal?.throwIfAborted();
    toolVersion = null;
  }

  const evidence = await inspectMediaIntegrity(filePath, options);
  options.signal?.throwIfAborted();
  const after = await mediaIntegritySourceSnapshot(filePath);
  options.signal?.throwIfAborted();
  if (!sameIntegritySource(before, after)) return { status: "source_changed", record: null };

  return {
    status: "captured",
    record: {
      schemaVersion: 1,
      contractVersion: "media-integrity-v2",
      audioIdentificationVersion: 1,
      decodeDiagnosticsVersion: 1,
      capturedAt: evidence.checkedAt,
      source: after,
      tool: {
        name: "ffmpeg",
        status: toolVersion ? "available" : "unavailable",
        version: toolVersion,
      },
      evidence,
    },
  };
}

export async function analyzeFile(
  filePath: string,
  runner: FfprobeRunner = defaultFfprobeRunner,
  signal?: AbortSignal
): Promise<TechnicalMediaInfo> {
  signal?.throwIfAborted();
  const output = signal ? await runner(filePath, signal) : await runner(filePath);
  signal?.throwIfAborted();
  const raw = JSON.parse(output) as FfprobeOutput;
  const streams = raw.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === "video");

  const hdrFormats: string[] = [];
  if (videoStream) {
    const transfer = videoStream.color_transfer ?? "";
    if (transfer === "smpte2084") hdrFormats.push("HDR10");
    if (transfer === "arib-std-b67") hdrFormats.push("HLG");
    const sideData = videoStream.side_data_list ?? [];
    if (sideData.some((d) => /dovi|dolby.?vision/i.test(d.side_data_type ?? "")))
      hdrFormats.push("DV");
  }
  const dovi = (videoStream?.side_data_list ?? []).find((d) => /dovi|dolby.?vision/i.test(d.side_data_type ?? ""));
  const dvProfile = typeof dovi?.dv_profile === "number" && Number.isInteger(dovi.dv_profile) ? dovi.dv_profile : null;
  const embeddedAudioMetadata = readEmbeddedAudioMetadata(raw);

  return {
    ...(embeddedAudioMetadata ? { embeddedAudioMetadata } : {}),
    ...(Object.hasOwn(raw, "chapters") ? { embeddedAudioMetadataStatus: embeddedAudioMetadata ? "recorded" as const : "unsupported" as const } : {}),
    container: raw.format?.format_name?.split(",")[0] ?? null,
    durationSeconds: raw.format?.duration ? Number(raw.format.duration) : null,
    video: videoStream
      ? {
          codec: videoStream.codec_name ?? null,
          width: videoStream.width ?? null,
          height: videoStream.height ?? null,
          hdrFormats,
          ...(dvProfile !== null ? { dvProfile } : {}),
          bitDepth: videoStream.bits_per_raw_sample
            ? Number(videoStream.bits_per_raw_sample)
            : null,
        }
      : null,
    audio: streams
      .filter((s) => s.codec_type === "audio")
      .map((s) => ({
        codec: s.codec_name ?? "unknown",
        channels: s.channels ?? null,
        language: s.tags?.language ?? null,
        ...(typeof s.profile === "string" && s.profile.length > 0 && s.profile.length <= 80 ? { profile: s.profile } : {}),
        ...(typeof s.bit_rate === "string" && /^\d+$/.test(s.bit_rate) && Number.isSafeInteger(Number(s.bit_rate)) && Number(s.bit_rate) > 0 && Number(s.bit_rate) <= 10_000_000_000
          ? { bitrate: Number(s.bit_rate) } : {}),
      })),
    subtitles: streams
      .filter((s) => s.codec_type === "subtitle")
      .map((s) => ({
        language: s.tags?.language ?? null,
        forced: s.disposition?.forced === 1,
        hearingImpaired: s.disposition?.hearing_impaired === 1,
        codec: s.codec_name ?? null,
      })),
    bitrate: raw.format?.bit_rate ? Number(raw.format.bit_rate) : null,
    analyzedAt: new Date().toISOString(),
  };
}

/** Image-based subtitle codecs: displayable by players, but not text (no SRT without OCR). */
const BITMAP_SUBTITLE_CODECS = new Set([
  "hdmv_pgs_subtitle",
  "pgssub",
  "dvd_subtitle",
  "dvdsub",
  "dvb_subtitle",
  "xsub",
]);
export function isBitmapSubtitleCodec(codec: string | null | undefined): boolean {
  return Boolean(codec && BITMAP_SUBTITLE_CODECS.has(codec.toLowerCase()));
}

export interface ClaimMismatch {
  field: "resolution" | "codec" | "hdr" | "duration";
  claimed: string;
  actual: string;
}

/** Compares a release-name claim against measured facts. Flags — never deletes (constitution). */
export function compareClaimVsActual(
  claim: { resolution: number | null; videoCodec: string | null; hdr: string[] },
  actual: TechnicalMediaInfo
): ClaimMismatch[] {
  const mismatches: ClaimMismatch[] = [];
  if (claim.resolution != null && actual.video?.height != null) {
    // widescreen movies encode fewer than nominal lines; accept a generous band
    const height = actual.video.height;
    const expectedMin = claim.resolution * 0.4;
    const expectedMax = claim.resolution * 1.15;
    if (height < expectedMin || height > expectedMax) {
      mismatches.push({
        field: "resolution",
        claimed: `${claim.resolution}p`,
        actual: `${height} lines`,
      });
    }
  }
  if (claim.videoCodec && actual.video?.codec) {
    const map: Record<string, string[]> = {
      x264: ["h264", "avc"],
      x265: ["hevc", "h265"],
      av1: ["av1"],
      xvid: ["mpeg4", "xvid"],
    };
    const accepted = map[claim.videoCodec] ?? [claim.videoCodec];
    if (!accepted.includes(actual.video.codec.toLowerCase())) {
      mismatches.push({ field: "codec", claimed: claim.videoCodec, actual: actual.video.codec });
    }
  }
  for (const hdr of claim.hdr) {
    if (
      !actual.video?.hdrFormats.includes(hdr) &&
      !(hdr === "DV" && actual.video?.hdrFormats.includes("HDR10"))
    ) {
      mismatches.push({
        field: "hdr",
        claimed: hdr,
        actual: actual.video?.hdrFormats.join("/") || "SDR",
      });
    }
  }
  return mismatches;
}

interface FfprobeOutput {
  format?: { format_name?: string; duration?: string; bit_rate?: string };
  streams?: {
    codec_type?: string;
    codec_name?: string;
    profile?: string;
    bit_rate?: string;
    width?: number;
    height?: number;
    channels?: number;
    color_transfer?: string;
    bits_per_raw_sample?: string;
    tags?: { language?: string };
    disposition?: { forced?: number; hearing_impaired?: number };
    side_data_list?: { side_data_type?: string; dv_profile?: number }[];
  }[];
}
