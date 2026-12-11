import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { sourceContentSnapshot } from "@mediarr/storage";
import {
  probeAudiobookFile,
  type AudioProbeRunner,
  type AudiobookProbe,
  type AudiobookTags,
} from "./probe.js";
import type { ChapterRecord } from "./chapters.js";

/**
 * Optional M4B generation — NEVER mandatory acquisition behavior. It is a normal, verifiable
 * transformation: staged merge → Media Truth → timeline/chapter/tag verification → (caller) commit.
 * ffmpeg is invoked ONLY through a safe argv spawn (never a concatenated shell string). Originals are
 * never touched here; the caller may recycle sources by explicit policy AFTER this returns a validated
 * result. Full provenance (sources, tool version, options, timestamp, output checksum, chapter source)
 * is returned for the durable record.
 */

export interface FfmpegRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Grace period after SIGTERM before forced termination. Primarily configurable for tests. */
  killGraceMs?: number;
}
export type FfmpegRunner = (
  args: string[],
  options?: FfmpegRunOptions
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

export const spawnFfmpeg =
  (command = process.env.MEDIARR_FFMPEG_PATH ?? "ffmpeg"): FfmpegRunner =>
  (args, options = {}) =>
    new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(options.signal.reason ?? new Error("ffmpeg cancelled"));
        return;
      }
      // SAFE: argv array, shell:false — no interpolation, no injection surface.
      const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let outputBytes = 0;
      let settled = false;
      let pendingError: unknown | null = null;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? 1024 * 1024);
      const timeoutMs = Math.max(1, options.timeoutMs ?? 2 * 60 * 60_000);
      const killGraceMs = Math.max(1, options.killGraceMs ?? 2_000);
      const onAbort = (): void => stop(options.signal?.reason ?? new Error("ffmpeg cancelled"));
      const cleanup = (): void => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const finish = (code: number | null, error: unknown | null = pendingError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error !== null) reject(error);
        else resolve({ stdout, stderr, code });
      };
      const stop = (error: unknown): void => {
        if (settled || pendingError !== null) return;
        pendingError = error;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, killGraceMs);
        killTimer.unref();
      };
      const timer = setTimeout(
        () => stop(new Error(`ffmpeg timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
      timer.unref();
      const append = (stream: "stdout" | "stderr", chunk: Buffer): void => {
        outputBytes += chunk.byteLength;
        if (outputBytes > maxOutputBytes) {
          stop(new Error(`ffmpeg output exceeded ${maxOutputBytes} bytes`));
          return;
        }
        if (stream === "stdout") stdout += chunk.toString();
        else stderr += chunk.toString();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (c: Buffer) => append("stdout", c));
      child.stderr.on("data", (c: Buffer) => append("stderr", c));
      child.on("error", (error) => {
        if (child.pid === undefined) finish(null, error);
        else stop(error);
      });
      child.on("close", (code) => finish(code));
    });

export async function ffmpegVersion(
  runner: FfmpegRunner,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const { stdout } = await runner(["-version"], {
      ...(signal ? { signal } : {}),
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    return /ffmpeg version (\S+)/.exec(stdout)?.[1] ?? "unknown";
  } catch {
    return null;
  }
}

/** ffmpeg concat-demuxer list with single quotes escaped so a hostile path cannot break out. */
export function buildConcatList(files: string[]): string {
  return files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n") + "\n";
}

export const M4B_CHAPTER_MUX_TOLERANCE_MS = 1;
type ChapterRecipe = { title: string; startMs: number; endMs: number };

/** One millisecond recipe shared by metadata serialization and post-mux verification. */
function chapterRecipe(
  chapters: readonly ChapterRecord[],
  duration?: number | null
): ChapterRecipe[] {
  const sorted = [...chapters].sort((a, b) => a.idx - b.idx);
  const indexes = new Set<number>();
  let previousEnd = 0;
  return sorted.map((ch) => {
    const startMs = Math.round(ch.startSeconds * 1000);
    // Preserve the existing explicit ffmetadata recipe for an unspecified end.
    const endMs = ch.endSeconds == null ? startMs + 1 : Math.round(ch.endSeconds * 1000);
    if (
      !Number.isSafeInteger(ch.idx) ||
      ch.idx < 0 ||
      indexes.has(ch.idx) ||
      typeof ch.title !== "string" ||
      !ch.title.trim() ||
      !Number.isFinite(ch.startSeconds) ||
      ch.startSeconds < 0 ||
      (ch.endSeconds != null && !Number.isFinite(ch.endSeconds)) ||
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      endMs <= startMs ||
      startMs < previousEnd ||
      (duration != null && endMs > Math.round(duration * 1000) + M4B_CHAPTER_MUX_TOLERANCE_MS)
    )
      throw new Error("Requested chapter timeline is invalid");
    indexes.add(ch.idx);
    previousEnd = endMs;
    return { title: ch.title, startMs, endMs };
  });
}

type VerifiableTag = "title" | "author" | "album" | "albumArtist" | "narrator" | "date";
const tagAliases = new Map<string, VerifiableTag>([
  ["title", "title"],
  ["artist", "author"],
  ["author", "author"],
  ["album", "album"],
  ["album_artist", "albumArtist"],
  ["albumartist", "albumArtist"],
  ["album artist", "albumArtist"],
  ["composer", "narrator"],
  ["narrator", "narrator"],
  ["reader", "narrator"],
  ["date", "date"],
  ["year", "date"],
  ["originaldate", "date"],
]);
function requestedTags(
  tags: Record<string, string | null | undefined>
): Partial<Pick<AudiobookTags, VerifiableTag>> {
  const expected: Partial<Record<VerifiableTag, string>> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (value == null || value === "") continue;
    const field = tagAliases.get(key.toLowerCase());
    if (
      !field ||
      typeof value !== "string" ||
      !value.trim() ||
      (expected[field] !== undefined && expected[field] !== value)
    )
      throw new Error("Requested output tags cannot be verified");
    expected[field] = value;
  }
  return expected;
}

function outputChaptersMatch(probe: AudiobookProbe, recipe: readonly ChapterRecipe[]): boolean {
  if (probe.chapters.length !== recipe.length) return false;
  let previousEnd = 0;
  for (const [index, ch] of probe.chapters.entries()) {
    const expected = recipe[index]!;
    const startMs = Math.round(ch.startSeconds * 1000);
    const endMs = ch.endSeconds == null ? NaN : Math.round(ch.endSeconds * 1000);
    if (
      !Number.isFinite(ch.startSeconds) ||
      ch.startSeconds < 0 ||
      ch.endSeconds == null ||
      !Number.isFinite(ch.endSeconds) ||
      ch.endSeconds <= ch.startSeconds ||
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      endMs <= startMs ||
      startMs + M4B_CHAPTER_MUX_TOLERANCE_MS < previousEnd ||
      endMs > Math.round(probe.durationSeconds! * 1000) + M4B_CHAPTER_MUX_TOLERANCE_MS ||
      ch.title !== expected.title ||
      Math.abs(startMs - expected.startMs) > M4B_CHAPTER_MUX_TOLERANCE_MS ||
      Math.abs(endMs - expected.endMs) > M4B_CHAPTER_MUX_TOLERANCE_MS
    )
      return false;
    previousEnd = endMs;
  }
  return true;
}

/** ffmetadata document carrying tags + chapters (chapter TIMEBASE 1/1000, START/END in ms). */
export function buildFfmetadata(
  tags: Record<string, string | null | undefined>,
  chapters: ChapterRecord[]
): string {
  const esc = (v: string): string => v.replace(/([=;#\\\n])/g, "\\$1");
  const lines = [";FFMETADATA1"];
  for (const [k, v] of Object.entries(tags)) {
    if (v != null && v !== "") lines.push(`${esc(k)}=${esc(String(v))}`);
  }
  for (const ch of chapterRecipe(chapters)) {
    lines.push(
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${ch.startMs}`,
      `END=${ch.endMs}`,
      `title=${esc(ch.title)}`
    );
  }
  return lines.join("\n") + "\n";
}

export interface M4bProvenance {
  sourceFiles: string[];
  sourceRepresentationId: string | null;
  tool: "ffmpeg";
  toolVersion: string | null;
  options: string[];
  timestamp: string;
  outputChecksum: string | null;
  chapterSource: string;
}

export interface GenerateM4bResult {
  status: "generated" | "validation-failed";
  outputPath: string | null;
  probe: AudiobookProbe | null;
  provenance: M4bProvenance;
  reason: string | null;
}

/**
 * Merges the ordered source files into a single M4B in the staging directory, embeds chapters/tags/
 * cover, then verifies the output by Media Truth (readable audio, mp4 container, total duration within
 * tolerance of the expected timeline, exact requested tags and chapter recipe, and a complete strict
 * audio decode). This proves readable output, not lossless equivalence to the source. The
 * caller commits + optionally recycles sources. Sources are never mutated here.
 */
export async function generateM4B(opts: {
  sourceFiles: string[];
  sourceRepresentationId?: string | null;
  outputPath: string;
  stagingDir: string;
  chapters: ChapterRecord[];
  tags?: Record<string, string | null | undefined>;
  coverPath?: string | null;
  expectedDurationSeconds?: number | null;
  chapterSource?: string;
  ffmpeg: FfmpegRunner;
  probeRunner?: AudioProbeRunner;
  bitrate?: string;
  signal?: AbortSignal;
  ffmpegTimeoutMs?: number;
}): Promise<GenerateM4bResult> {
  const provenance: M4bProvenance = {
    sourceFiles: opts.sourceFiles,
    sourceRepresentationId: opts.sourceRepresentationId ?? null,
    tool: "ffmpeg",
    toolVersion: null,
    options: [],
    timestamp: new Date().toISOString(),
    outputChecksum: null,
    chapterSource: opts.chapterSource ?? opts.chapters[0]?.source ?? "none",
  };
  const failed = (reason: string, probe: AudiobookProbe | null = null): GenerateM4bResult => ({
    status: "validation-failed",
    outputPath: null,
    probe,
    provenance,
    reason,
  });
  if (opts.signal?.aborted) return failed("M4B generation was cancelled");
  if (
    opts.expectedDurationSeconds != null &&
    (!Number.isFinite(opts.expectedDurationSeconds) || opts.expectedDurationSeconds <= 0)
  )
    return failed("expected source duration is invalid");
  let recipe: ChapterRecipe[];
  let expectedTags: ReturnType<typeof requestedTags>;
  try {
    recipe = chapterRecipe(opts.chapters, opts.expectedDurationSeconds);
  } catch {
    return failed("requested chapter timeline is invalid");
  }
  try {
    expectedTags = requestedTags(opts.tags ?? {});
  } catch {
    return failed("requested output tags cannot be verified");
  }
  provenance.toolVersion = await ffmpegVersion(opts.ffmpeg, opts.signal);
  if (opts.signal?.aborted) return failed("M4B generation was cancelled");
  const listPath = path.join(opts.stagingDir, "concat.txt");
  const metaPath = path.join(opts.stagingDir, "ffmeta.txt");
  await writeFile(listPath, buildConcatList(opts.sourceFiles));
  await writeFile(metaPath, buildFfmetadata(opts.tags ?? {}, opts.chapters));

  // argv array only — every path is a discrete element, never concatenated into a shell command
  const args = [
    "-hide_banner",
    "-nostdin",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listPath,
    "-i",
    metaPath,
  ];
  if (opts.coverPath) args.push("-i", opts.coverPath);
  args.push("-map", "0:a", "-map_metadata", "1", "-map_chapters", "1");
  if (opts.coverPath) args.push("-map", "2:v", "-disposition:v", "attached_pic");
  args.push("-c:a", "aac", "-b:a", opts.bitrate ?? "128k", "-f", "mp4", "-y", opts.outputPath);

  provenance.options = args;

  const run = await opts.ffmpeg(args, {
    ...(opts.signal ? { signal: opts.signal } : {}),
    timeoutMs: opts.ffmpegTimeoutMs ?? 2 * 60 * 60_000,
    maxOutputBytes: 1024 * 1024,
  });
  if (run.code !== 0) {
    return {
      status: "validation-failed",
      outputPath: null,
      probe: null,
      provenance,
      reason: `ffmpeg exited ${run.code}: ${run.stderr.slice(-300)}`,
    };
  }

  // Pin the complete output before either semantic validation or decode can observe it. Neither
  // step may promote a replacement or rewritten file into the checksum returned to the caller.
  const original = await sourceContentSnapshot(opts.outputPath, undefined, opts.signal).catch(
    () => null
  );
  if (!original) return failed("generated output checksum could not be verified");

  // Media Truth on the OUTPUT — the generated file is verified before the caller may recycle sources
  const probe = await probeAudiobookFile(opts.outputPath, opts.probeRunner).catch(() => null);
  if (!probe || !probe.hasAudio) {
    return {
      status: "validation-failed",
      outputPath: null,
      probe,
      provenance,
      reason: "generated file is not readable audio (Media Truth)",
    };
  }
  if (probe.container !== "mp4-aac" && probe.container !== "alac") {
    return {
      status: "validation-failed",
      outputPath: null,
      probe,
      provenance,
      reason: `generated container ${probe.container} is not an M4B/mp4 audio`,
    };
  }
  if (probe.audioStreams.some((stream) => stream.codec !== "aac" || stream.container !== "mp4-aac"))
    return failed("generated audio streams do not match the requested AAC recipe", probe);
  if (
    probe.durationSeconds == null ||
    !Number.isFinite(probe.durationSeconds) ||
    probe.durationSeconds <= 0
  ) {
    return {
      status: "validation-failed",
      outputPath: null,
      probe,
      provenance,
      reason: "generated duration is missing or invalid",
    };
  }
  if (opts.expectedDurationSeconds != null) {
    // Codec padding needs a small allowance; a two-minute minimum accepted severely truncated
    // short recordings. Keep the existing relative allowance, bounded for long books.
    const tolerance = Math.max(1, Math.min(120, opts.expectedDurationSeconds * 0.03));
    if (Math.abs(probe.durationSeconds - opts.expectedDurationSeconds) > tolerance) {
      return {
        status: "validation-failed",
        outputPath: null,
        probe,
        provenance,
        reason: `generated duration ${Math.round(probe.durationSeconds)}s deviates from expected ${opts.expectedDurationSeconds}s`,
      };
    }
  }
  if (probe.chapters.length !== recipe.length) {
    return {
      status: "validation-failed",
      outputPath: null,
      probe,
      provenance,
      reason: `requested ${opts.chapters.length} chapters but generated ${probe.chapters.length}`,
    };
  }

  if (!outputChaptersMatch(probe, recipe))
    return failed("generated chapter titles or timeline do not match the requested recipe", probe);
  if (
    Object.entries(expectedTags).some(
      ([field, value]) => probe.tags[field as VerifiableTag] !== value
    )
  )
    return failed("generated output tags do not match requested metadata", probe);
  if (opts.signal?.aborted) return failed("M4B generation was cancelled", probe);
  // Probe headers do not decode packets. Consume every audio stream, with errors fatal, before
  // returning any artifact that the caller may place or use to authorize source recycling.
  try {
    const decoded = await opts.ffmpeg(
      [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-err_detect",
        "explode",
        "-i",
        opts.outputPath,
        "-map",
        "0:a",
        "-vn",
        "-sn",
        "-dn",
        "-f",
        "null",
        "-",
      ],
      {
        ...(opts.signal ? { signal: opts.signal } : {}),
        timeoutMs: opts.ffmpegTimeoutMs ?? 2 * 60 * 60_000,
        maxOutputBytes: 1024 * 1024,
      }
    );
    if (opts.signal?.aborted || decoded.code !== 0 || decoded.stderr.trim())
      return failed("generated output failed complete audio decode validation", probe);
  } catch {
    return failed("generated output failed complete audio decode validation", probe);
  }

  const verified = await sourceContentSnapshot(
    opts.outputPath,
    original.identity,
    opts.signal
  ).catch(() => null);
  if (
    !verified ||
    verified.sha256 !== original.sha256 ||
    verified.mtimeNs !== original.mtimeNs ||
    verified.ctimeNs !== original.ctimeNs
  )
    return failed("generated output changed during validation", probe);
  if (opts.signal?.aborted) return failed("M4B generation was cancelled", probe);
  provenance.outputChecksum = original.sha256;
  return { status: "generated", outputPath: opts.outputPath, probe, provenance, reason: null };
}
