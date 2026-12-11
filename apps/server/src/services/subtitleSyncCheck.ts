import { readFile, stat } from "node:fs/promises";
import type { Db } from "@mediarr/database";
import { normalizeToUtf8 } from "@mediarr/subtitles";
import { parseCues, type TranscriptCue } from "./transcriptSearch.js";

/**
 * FE111: does an external subtitle run in time with the speech? Compared against a speech-to-text
 * subtitle Mediarr already made for the same file and language (origin "transcribed"). Matching
 * cues are paired on shared words; a consistent difference is a fixed offset that the existing
 * guarded sync step can apply. Read-only: nothing is transcribed, written or changed here.
 */

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_DELTA_MS = 60_000;
const TOLERANCE_MS = 400;
const IN_SYNC_MS = 300;
const MIN_PAIRS = 5;

const words = (text: string): Set<string> =>
  new Set(
    text
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= 4)
  );

function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared / Math.min(a.size, b.size);
}

export type SyncVerdict = "in-sync" | "offset" | "unclear";

export interface SyncEstimate {
  verdict: SyncVerdict;
  /** the offset to add to every cue (ms); null when unclear */
  offsetMs: number | null;
  pairs: number;
  /** share of pairs that agree with the offset within 0.4 s */
  agreement: number;
}

/** Pair subtitle cues with transcript cues on shared words and read the typical time difference. */
export function estimateOffset(subtitle: readonly TranscriptCue[], transcript: readonly TranscriptCue[]): SyncEstimate {
  const reference = transcript.map((cue) => ({ ms: cue.startSeconds * 1000, words: words(cue.text) })).filter((cue) => cue.words.size > 0);
  const deltas: number[] = [];
  for (const cue of subtitle) {
    const own = words(cue.text);
    if (own.size < 2) continue;
    const at = cue.startSeconds * 1000;
    let best: { score: number; delta: number } | null = null;
    for (const candidate of reference) {
      const delta = candidate.ms - at;
      if (Math.abs(delta) > MAX_DELTA_MS) continue;
      const score = overlap(own, candidate.words);
      if (score >= 0.6 && (!best || score > best.score || (score === best.score && Math.abs(delta) < Math.abs(best.delta))))
        best = { score, delta };
    }
    if (best) deltas.push(best.delta);
  }
  if (deltas.length < MIN_PAIRS) return { verdict: "unclear", offsetMs: null, pairs: deltas.length, agreement: 0 };
  const sorted = [...deltas].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const agreeing = deltas.filter((delta) => Math.abs(delta - median) <= TOLERANCE_MS).length;
  const agreement = Math.round((agreeing / deltas.length) * 100) / 100;
  if (agreement < 0.6) return { verdict: "unclear", offsetMs: null, pairs: deltas.length, agreement };
  const offsetMs = Math.round(median / 10) * 10;
  return { verdict: Math.abs(offsetMs) < IN_SYNC_MS ? "in-sync" : "offset", offsetMs, pairs: deltas.length, agreement };
}

async function readCues(filePath: string): Promise<TranscriptCue[] | null> {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile() || info.size > MAX_BYTES) return null;
  const bytes = await readFile(filePath).catch(() => null);
  return bytes ? parseCues(normalizeToUtf8(bytes).text) : null;
}

export type SyncCheck =
  | { state: "not-external" }
  | { state: "no-transcript"; language: string }
  | { state: "unreadable" }
  | ({ state: "checked"; transcriptId: string; transcriptCreatedAt: string } & SyncEstimate);

const base = (language: string) => language.toLowerCase().split(/[-_]/)[0]!;

/** Check one active external subtitle against the transcribed subtitle of the same file. */
export async function checkSubtitleSync(db: Db, artifactId: string): Promise<SyncCheck> {
  const artifact = await db
    .selectFrom("subtitle_artifacts")
    .select(["id", "media_file_asset_id", "language", "kind", "path"])
    .where("id", "=", artifactId)
    .where("superseded_at", "is", null)
    .executeTakeFirst();
  if (!artifact || artifact.kind !== "external" || !artifact.path) return { state: "not-external" };
  const candidates = await db
    .selectFrom("subtitle_artifacts")
    .select(["id", "language", "path", "created_at"])
    .where("media_file_asset_id", "=", artifact.media_file_asset_id)
    .where("origin", "=", "transcribed")
    .where("superseded_at", "is", null)
    .where("id", "!=", artifact.id)
    .orderBy("created_at", "desc")
    .execute();
  const transcript = candidates.find((row) => row.path && base(row.language) === base(artifact.language));
  if (!transcript?.path) return { state: "no-transcript", language: artifact.language };
  const [subtitle, reference] = await Promise.all([readCues(artifact.path), readCues(transcript.path)]);
  if (!subtitle || !reference) return { state: "unreadable" };
  return { state: "checked", transcriptId: transcript.id, transcriptCreatedAt: transcript.created_at, ...estimateOffset(subtitle, reference) };
}
