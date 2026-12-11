import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Db } from "@mediarr/database";
import type { FingerprintProvider } from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";
import { verifyMusicPath } from "./musicDeduplication.js";

/**
 * Audio fingerprinting (master TODO 149), optional and review-only. FFmpeg's Chromaprint muxer computes
 * an acoustic fingerprint and AcoustID maps it to MusicBrainz recording ids; Mediarr compares those
 * with the recording the track is matched to and reports match / mismatch / unknown. Nothing is
 * re-tagged, re-matched or replaced from the answer, and nothing is sent to AcoustID unless the
 * owner configured an application key.
 */
export type FpcalcRunner = (filePath: string) => Promise<string>;

// Match the existing Music audio-inspection duration bound, independently of the 120-second window.
const MAX_AUDIO_DURATION_SECONDS = 31_536_000;
function measuredDuration(value: unknown): number {
  if (
    !(typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))) ||
    !Number.isFinite(Number(value)) ||
    Number(value) <= 0 ||
    Number(value) > MAX_AUDIO_DURATION_SECONDS
  )
    throw new Error("Audio duration is unavailable or outside the supported Music range.");
  return Number(value);
}

/** Preserve the injectable fpcalc JSON contract using the tools already shipped in the image. */
export const defaultFpcalcRunner: FpcalcRunner = async (filePath) => {
  const options = { timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true };
  const probe = await promisify(execFile)(
    process.env.MEDIARR_FFPROBE_PATH ?? "ffprobe",
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-select_streams",
      "a",
      "-show_entries",
      "stream=codec_name,duration:format=duration",
      "-of",
      "json",
      "-i",
      filePath,
    ],
    options
  );
  let metadata: {
    streams?: { codec_name?: unknown; duration?: unknown }[];
    format?: { duration?: unknown };
  };
  try {
    metadata = JSON.parse(probe.stdout);
  } catch {
    throw new Error("Audio probe returned invalid metadata.");
  }
  const audio = metadata?.streams;
  if (
    !Array.isArray(audio) ||
    audio.length !== 1 ||
    typeof audio[0]?.codec_name !== "string" ||
    !/^[a-z0-9_]{1,128}$/.test(audio[0].codec_name) ||
    audio[0].codec_name === "unknown"
  )
    throw new Error("A single identified audio stream is required for fingerprinting.");
  // fpcalc prefers audio-stream duration, falling back to the container only when it is absent.
  const duration = measuredDuration(
    audio[0].duration === undefined || audio[0].duration === "N/A"
      ? metadata.format?.duration
      : audio[0].duration
  );
  const { stdout } = await promisify(execFile)(
    process.env.MEDIARR_FFMPEG_PATH ?? "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-t",
      "120",
      "-ac",
      "1",
      "-ar",
      "11025",
      "-c:a",
      "pcm_s16le",
      "-f",
      "chromaprint",
      "-algorithm",
      "1",
      "-fp_format",
      "base64",
      "pipe:1",
    ],
    options
  );
  return JSON.stringify({ duration, fingerprint: stdout.trim() });
};

export class ChromaprintProvider implements FingerprintProvider {
  readonly key = "chromaprint-acoustid";
  constructor(
    private readonly http: HttpRequester,
    private readonly apiKey: () => Promise<string | null>,
    private readonly runner: FpcalcRunner = defaultFpcalcRunner
  ) {}

  /** Local fingerprint plus full track duration; this does not need credentials or HTTP. */
  async measure(filePath: string): Promise<{ fingerprint: string; durationSeconds: number }> {
    const result = await this.runner(filePath);
    let parsed: { fingerprint?: unknown; duration?: unknown };
    try {
      const value: unknown = JSON.parse(result);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      parsed = value;
    } catch {
      throw new Error("Chromaprint returned invalid measurement data.");
    }
    if (
      typeof parsed.fingerprint !== "string" ||
      !/^[A-Za-z0-9_-]{16,}$/.test(parsed.fingerprint)
    ) {
      throw new Error("Chromaprint returned no fingerprint");
    }
    const durationSeconds = measuredDuration(parsed.duration);
    return {
      fingerprint: parsed.fingerprint,
      durationSeconds: Math.round(durationSeconds),
    };
  }

  async fingerprint(filePath: string): Promise<string> {
    return (await this.measure(filePath)).fingerprint;
  }

  async lookup(fingerprint: string, durationSeconds: number) {
    const key = await this.apiKey();
    if (!key) throw new Error("AcoustID is not configured");
    const res = await this.http.request("https://api.acoustid.org/v2/lookup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        client: key,
        meta: "recordingids",
        duration: String(Math.max(1, Math.round(durationSeconds))),
        fingerprint,
      }).toString(),
      timeoutMs: 20_000,
      maxResponseBytes: 1024 * 1024,
    });
    const body = res.json() as {
      status?: string;
      error?: { message?: string };
      results?: { score?: number; recordings?: { id?: string }[] }[];
    } | null;
    if (res.statusCode !== 200 || body?.status !== "ok") {
      throw new Error(`AcoustID lookup failed (HTTP ${res.statusCode})`);
    }
    return (body.results ?? []).flatMap((result) =>
      (result.recordings ?? [])
        .filter((recording): recording is { id: string } => typeof recording.id === "string")
        .map((recording) => ({ recordingId: recording.id, score: Number(result.score ?? 0) }))
    );
  }
}

export type FingerprintVerdict =
  "match" | "mismatch" | "unknown" | "no-recording" | "no-file" | "outside-library";

/** Minimum AcoustID score for a recording to count as evidence. */
const MIN_SCORE = 0.8;

export async function verifyTrackFingerprint(
  db: Db,
  input: { trackId: string; musicRoot: string; provider: ChromaprintProvider }
): Promise<{
  trackId: string;
  verdict: FingerprintVerdict;
  expectedRecordingId: string | null;
  candidates: { recordingId: string; score: number }[];
}> {
  const track = await db
    .selectFrom("tracks")
    .select(["id", "recording_external_id"])
    .where("id", "=", input.trackId)
    .executeTakeFirst();
  const expected = track?.recording_external_id ?? null;
  const answer = (
    verdict: FingerprintVerdict,
    candidates: { recordingId: string; score: number }[] = []
  ) => ({
    trackId: input.trackId,
    verdict,
    expectedRecordingId: expected,
    candidates,
  });
  const file = await db
    .selectFrom("track_file_mappings as m")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select(["f.path"])
    .where("m.track_id", "=", input.trackId)
    .where("f.missing_since", "is", null)
    .orderBy("f.path")
    .executeTakeFirst();
  if (!file) return answer("no-file");
  const contained = await verifyMusicPath(input.musicRoot, file.path).then(
    () => true,
    () => false
  );
  if (!contained) return answer("outside-library");
  const measured = await input.provider.measure(file.path);
  const candidates = (await input.provider.lookup(measured.fingerprint, measured.durationSeconds))
    .filter((candidate) => candidate.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  if (!expected) return answer("no-recording", candidates);
  if (candidates.length === 0) return answer("unknown");
  return answer(
    candidates.some((candidate) => candidate.recordingId === expected) ? "match" : "mismatch",
    candidates
  );
}
