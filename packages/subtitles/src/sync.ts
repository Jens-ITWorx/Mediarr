import { nativeTimingPreview } from "@mediarr/storage/native-media";
import fsp from "node:fs/promises";
import path from "node:path";
import { normalizeToUtf8 } from "./charset.js";

/** Formats for which Mediarr can apply a deterministic timing offset without a third-party tool. */
export type SyncableSubtitleFormat = "srt" | "vtt";

export const MAX_SUBTITLE_SYNC_OFFSET_MS = 24 * 60 * 60 * 1000;
export const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;

export interface SubtitleSyncCuePreview {
  line: number;
  startMs: number;
  endMs: number;
  syncedStartMs: number;
  syncedEndMs: number;
  clamped: boolean;
  /** VI059: the cue's text as plain lines (tags removed, bounded); only on a preview that asks. */
  text?: string[];
}

/** VI059: at most this many lines of at most this many characters per previewed cue. */
export const PREVIEW_CUE_LINES = 3;
export const PREVIEW_CUE_CHARS = 160;

/** VI059: a cue line as it is read on screen: markup (<i>, {\an8}, ASS overrides) removed, bounded. */
export function plainCueLine(line: string): string {
  const plain = line
    .replace(/<[^>]{0,200}>/g, "")
    .replace(/\{[^}]{0,200}\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > PREVIEW_CUE_CHARS ? `${plain.slice(0, PREVIEW_CUE_CHARS - 1)}…` : plain;
}

export interface SubtitleSyncPreview {
  format: SyncableSubtitleFormat;
  offsetMs: number;
  cueCount: number;
  clampedCueCount: number;
  cues: SubtitleSyncCuePreview[];
}

export interface SubtitleSyncTextResult {
  text: string;
  preview: SubtitleSyncPreview;
}

function formatOf(value: string | null | undefined): SyncableSubtitleFormat {
  const format = (value ?? "").replace(/^\./, "").toLowerCase();
  if (format === "srt" || format === "vtt") return format;
  throw new Error(`Subtitle synchronization supports SRT and WebVTT, not ${value ?? "unknown"}`);
}

function validOffset(offsetMs: number): void {
  if (
    !Number.isInteger(offsetMs) ||
    Math.abs(offsetMs) > MAX_SUBTITLE_SYNC_OFFSET_MS ||
    offsetMs === 0
  ) {
    throw new Error(
      `Subtitle synchronization offset must be a non-zero integer between -${MAX_SUBTITLE_SYNC_OFFSET_MS} and ${MAX_SUBTITLE_SYNC_OFFSET_MS} milliseconds`
    );
  }
}

function parseTimestamp(value: string): number {
  const parts = value.replace(",", ".").split(":");
  if (parts.length !== 2 && parts.length !== 3)
    throw new Error(`Invalid subtitle timestamp: ${value}`);
  const secondsPart = parts.at(-1)!;
  const seconds = Number(secondsPart);
  const minutes = Number(parts.at(-2));
  const hours = parts.length === 3 ? Number(parts[0]) : 0;
  if (
    !/^\d+(?:\.\d{3})$/.test(secondsPart) ||
    !/^\d+$/.test(parts.at(-2)!) ||
    (parts.length === 3 && !/^\d+$/.test(parts[0]!)) ||
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > 59 ||
    !Number.isInteger(hours) ||
    hours < 0 ||
    seconds < 0 ||
    seconds >= 60
  )
    throw new Error(`Invalid subtitle timestamp: ${value}`);
  return (hours * 3_600 + minutes * 60) * 1000 + Math.round(seconds * 1000);
}

function printTimestamp(milliseconds: number, format: SyncableSubtitleFormat): string {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const millis = milliseconds % 1000;
  const separator = format === "srt" ? "," : ".";
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}${separator}${String(millis).padStart(3, "0")}`;
}

/**
 * Applies one bounded timing offset to SRT/WebVTT cue boundaries.
 *
 * Cue text, cue ids, line endings and WebVTT settings are preserved. Negative resulting timestamps
 * are clamped to zero and surfaced in the preview; malformed cue timing fails closed rather than
 * producing a partially synchronized file.
 */
export function synchronizeSubtitleText(
  input: string,
  offsetMs: number,
  formatHint?: string | null,
  options: { cueText?: boolean } = {}
): SubtitleSyncTextResult {
  return processTiming(input, offsetMs, formatHint, options, true);
}

function cueLines(input: string, start: number) {
  const lines: string[] = [];
  const newline = /\r\n|[\r\n]/g;
  newline.lastIndex = start;
  while (start < input.length && lines.length < PREVIEW_CUE_LINES) {
    const next = newline.exec(input);
    const line = input.slice(start, next?.index ?? input.length);
    if (!line.trim() || line.includes("-->")) break;
    const plain = plainCueLine(line);
    if (plain) lines.push(plain);
    if (!next) break;
    start = newline.lastIndex;
  }
  return lines;
}

function processTiming(
  input: string,
  offsetMs: number,
  formatHint: string | null | undefined,
  options: { cueText?: boolean },
  rewrite: boolean
): SubtitleSyncTextResult {
  const format = formatOf(formatHint);
  validOffset(offsetMs);
  const cues: SubtitleSyncCuePreview[] = [];
  const cuePattern =
    /^(\s*)(\d+(?::\d{2}){1,2}[,.]\d{3})(\s*-->\s*)(\d+(?::\d{2}){1,2}[,.]\d{3})(.*)$/;
  const output: string[] = [];
  let copied = 0,
    start = 0,
    lineNumber = 0,
    cueCount = 0,
    clampedCueCount = 0;
  const newline = /\r\n|[\r\n]/g;
  while (start < input.length) {
    const next = newline.exec(input);
    const from = start;
    const end = next?.index ?? input.length;
    const line = input.slice(from, end);
    start = next ? newline.lastIndex : input.length;
    lineNumber++;
    if (!line.includes("-->")) continue;
    const match = cuePattern.exec(line);
    if (!match) throw new Error(`Invalid subtitle cue timing on line ${lineNumber}`);
    const startMs = parseTimestamp(match[2]!);
    const endMs = parseTimestamp(match[4]!);
    if (endMs < startMs)
      throw new Error(`Subtitle cue ends before it starts on line ${lineNumber}`);
    const shiftedStart = Math.max(0, startMs + offsetMs);
    const shiftedEnd = Math.max(0, endMs + offsetMs);
    const clamped = shiftedStart !== startMs + offsetMs || shiftedEnd !== endMs + offsetMs;
    cueCount++;
    if (clamped) clampedCueCount++;
    if (cues.length < 50) {
      cues.push({
        line: lineNumber,
        startMs,
        endMs,
        syncedStartMs: shiftedStart,
        syncedEndMs: shiftedEnd,
        clamped,
        ...(options.cueText ? { text: cueLines(input, start) } : {}),
      });
    }
    if (rewrite) {
      output.push(
        input.slice(copied, from),
        match[1]!,
        printTimestamp(shiftedStart, format),
        match[3]!,
        printTimestamp(shiftedEnd, format),
        match[5]!
      );
      copied = end;
    }
  }
  if (!cueCount) throw new Error("No subtitle cues with supported timing were found");
  if (rewrite) output.push(input.slice(copied));
  return { text: output.join(""), preview: { format, offsetMs, cueCount, clampedCueCount, cues } };
}

export function previewSubtitleBytes(
  bytes: Buffer,
  offsetMs: number,
  formatHint?: string | null,
  options: { cueText?: boolean } = {}
): SubtitleSyncPreview {
  const format = formatOf(formatHint);
  validOffset(offsetMs);
  const data = nativeTimingPreview(bytes, offsetMs);
  if (data) {
    const cues: SubtitleSyncCuePreview[] = [];
    for (let i = 8; i < data.length; i += 20) {
      const line = data.readUInt32LE(i),
        startMs = data.readUInt32LE(i + 4),
        endMs = data.readUInt32LE(i + 8);
      const start = data.readUInt32LE(i + 12),
        end = data.readUInt32LE(i + 16);
      if (!line || startMs > endMs || start > end || end > bytes.length) break;
      cues.push({
        line,
        startMs,
        endMs,
        syncedStartMs: Math.max(0, startMs + offsetMs),
        syncedEndMs: Math.max(0, endMs + offsetMs),
        clamped: startMs + offsetMs < 0,
        ...(options.cueText ? { text: cueLines(bytes.toString("utf8", start, end), 0) } : {}),
      });
    }
    if (cues.length === Math.min(data.readUInt32LE(0), 50))
      return {
        format,
        offsetMs,
        cueCount: data.readUInt32LE(0),
        clampedCueCount: data.readUInt32LE(4),
        cues,
      };
  }
  return processTiming(normalizeToUtf8(bytes).text, offsetMs, format, options, false).preview;
}

export async function previewSubtitleFile(
  filePath: string,
  offsetMs: number,
  formatHint?: string | null
): Promise<SubtitleSyncPreview> {
  const stat = await fsp.lstat(filePath);
  if (!stat.isFile()) throw new Error("Subtitle source is not a regular file");
  if (stat.size > MAX_SUBTITLE_BYTES)
    throw new Error("Subtitle source exceeds the 16 MiB safety limit");
  return previewSubtitleBytes(await fsp.readFile(filePath), offsetMs, formatHint);
}

export function synchronizedSubtitlePath(sourcePath: string, offsetMs: number): string {
  validOffset(offsetMs);
  const parsed = path.parse(sourcePath);
  const sign = offsetMs < 0 ? "minus" : "plus";
  return path.join(
    parsed.dir,
    `${parsed.name}.synced-${sign}${Math.abs(offsetMs)}ms${parsed.ext || ".srt"}`
  );
}

export { formatOf as syncableSubtitleFormat };
