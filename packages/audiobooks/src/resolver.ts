import path from "node:path";

export const MAX_AUDIOBOOK_PART_COUNT = 4096;
export const MAX_AUDIOBOOK_PART_INDEX = 9999;
export const MAX_AUDIOBOOK_DISC_INDEX = 999;
export const MAX_AUDIOBOOK_MISSING_PARTS = 4096;

const validIndex = (value: number, maximum: number) =>
  Number.isSafeInteger(value) && value >= 1 && value <= maximum;

/**
 * Deterministic multi-file audiobook resolver. Ordering NEVER relies on lexicographic filenames
 * alone: embedded disc/track metadata wins, then structured naming evidence (Disc/CD, Part/Track,
 * "N of M"), and only as a last, stable tie-break the filename. It reports missing parts (gaps or a
 * short count vs provider evidence), duplicate parts, ambiguous files, measured total duration and
 * whether the set is complete against the edition's expected timeline.
 */

export interface ResolverInputFile {
  path: string;
  /** embedded disc/track from Media Truth (authoritative when present) */
  disc?: number | null;
  track?: number | null;
  durationSeconds?: number | null;
  title?: string | null;
}

export interface ResolvedPart {
  path: string;
  disc: number;
  part: number;
  durationSeconds: number | null;
  title: string | null;
  evidence: "embedded" | "filename" | "sequence";
}

export interface ResolveResult {
  parts: ResolvedPart[];
  missing: { disc: number; part: number; reason: string }[];
  duplicates: { disc: number; part: number; paths: string[] }[];
  ambiguous: string[];
  totalDurationSeconds: number | null;
  expectedPartCount: number | null;
  complete: boolean;
  warnings: string[];
}

const DISC_RE = /\b(?:disc|disk|cd)\s*[-_ ]?(\d+)\b/i;
const PART_RE = /\b(?:part|pt|chapter|chap|ch|track|trk|tr)\s*[-_ ]?(\d+)\b/i;
const N_OF_M_RE = /\b(\d+)\s*of\s*(\d+)\b/i;

/** Extract structured ordering evidence from a filename (never a bare lexicographic sort). */
export function parseFilenameEvidence(filePath: string): {
  disc: number | null;
  part: number | null;
  total: number | null;
  source: "filename" | null;
} {
  const base = path.basename(filePath, path.extname(filePath));
  const disc = DISC_RE.exec(base);
  const nOfM = N_OF_M_RE.exec(base);
  const part = PART_RE.exec(base);
  let partNum: number | null = null;
  let total: number | null = null;
  if (nOfM) {
    partNum = Number(nOfM[1]);
    total = Number(nOfM[2]);
  } else if (part) {
    partNum = Number(part[1]);
  } else {
    // last standalone integer that is not a 4-digit year (1900-2099) — structured, not lexicographic
    // Preserve whole numeric tokens so an oversized index cannot become a valid trailing chunk.
    const nums = [...base.matchAll(/\d+/g)].map((m) => m[0]);
    for (let i = nums.length - 1; i >= 0; i--) {
      const n = Number(nums[i]);
      const isYear = nums[i]!.length === 4 && n >= 1900 && n <= 2099;
      if (!isYear) {
        partNum = n;
        break;
      }
    }
  }
  const hasEvidence = disc != null || partNum != null;
  return {
    disc: disc ? Number(disc[1]) : null,
    part: partNum,
    total,
    source: hasEvidence ? "filename" : null,
  };
}

export function resolveAudiobookFiles(
  files: ResolverInputFile[],
  opts: { expectedPartCount?: number | null; expectedTotalDurationSeconds?: number | null } = {}
): ResolveResult {
  const warnings: string[] = [];
  const ambiguous: string[] = [];
  let evidenceTotal: number | null = null;
  let expectedPartCount: number | null = null;
  const review = (reason: string): ResolveResult => ({
    parts: [],
    missing: [],
    duplicates: [],
    ambiguous: files.slice(0, MAX_AUDIOBOOK_PART_COUNT).map((file) => file.path),
    totalDurationSeconds: null,
    expectedPartCount,
    complete: false,
    warnings: [reason],
  });
  if (
    opts.expectedPartCount != null &&
    !validIndex(opts.expectedPartCount, MAX_AUDIOBOOK_PART_COUNT)
  )
    return review(
      "Audiobook expected part count is invalid or exceeds the supported limit; review the Edition."
    );
  expectedPartCount = opts.expectedPartCount ?? null;
  if (files.length > MAX_AUDIOBOOK_PART_COUNT)
    return review("Audiobook file count exceeds the supported limit; review the source set.");

  const single = files.length === 1;
  // 1) assign (disc, part) from the strongest available evidence
  const staged: {
    file: ResolverInputFile;
    disc: number;
    part: number;
    evidence: ResolvedPart["evidence"];
    ordered: boolean;
  }[] = [];
  for (const f of files) {
    if (f.disc != null || f.track != null) {
      if (
        (f.disc != null && !validIndex(f.disc, MAX_AUDIOBOOK_DISC_INDEX)) ||
        (f.track != null && !validIndex(f.track, MAX_AUDIOBOOK_PART_INDEX))
      )
        return review(
          "Audiobook ordering evidence is invalid or exceeds the supported limit; review the source metadata."
        );
      staged.push({
        file: f,
        disc: f.disc ?? 1,
        part: f.track ?? 1,
        evidence: "embedded",
        ordered: true,
      });
      continue;
    }
    const fe = parseFilenameEvidence(f.path);
    if (
      (fe.disc != null && !validIndex(fe.disc, MAX_AUDIOBOOK_DISC_INDEX)) ||
      (fe.part != null && !validIndex(fe.part, MAX_AUDIOBOOK_PART_INDEX)) ||
      (fe.total != null && !validIndex(fe.total, MAX_AUDIOBOOK_PART_COUNT))
    )
      return review(
        "Audiobook filename ordering evidence is invalid or exceeds the supported limit; review the source names."
      );
    if (fe.total != null) evidenceTotal = Math.max(evidenceTotal ?? 0, fe.total);
    if (fe.part != null) {
      staged.push({
        file: f,
        disc: fe.disc ?? 1,
        part: fe.part,
        evidence: "filename",
        ordered: true,
      });
      continue;
    }
    // a lone file is trivially the whole book (part 1) — it needs no ordering evidence
    if (single) {
      staged.push({ file: f, disc: 1, part: 1, evidence: "sequence", ordered: true });
      continue;
    }
    ambiguous.push(f.path);
    staged.push({ file: f, disc: 1, part: 0, evidence: "sequence", ordered: false });
  }

  // 2) any file with no structured evidence is assigned a stable trailing sequence (flagged), so it is
  //    never silently interleaved by lexicographic accident
  const orderedCount = staged.filter((s) => s.ordered).length;
  let seq = orderedCount;
  for (const s of staged) {
    if (!s.ordered) {
      seq += 1;
      s.part = seq;
    }
  }
  if (ambiguous.length)
    warnings.push("Some Audiobook files lack ordering evidence; review their assigned sequence.");

  // 3) detect duplicates (same disc+part from >1 file)
  const byKey = new Map<string, typeof staged>();
  for (const s of staged) {
    const key = `${s.disc}:${s.part}`;
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push(s);
  }
  const duplicates: ResolveResult["duplicates"] = [];
  for (const [key, group] of byKey) {
    if (group.length > 1) {
      const [disc, part] = key.split(":").map(Number) as [number, number];
      duplicates.push({ disc, part, paths: group.map((g) => g.file.path) });
    }
  }

  // 4) build the ordered part list — sort by (disc, part) then filename ONLY as a final tie-break
  const parts: ResolvedPart[] = staged
    .slice()
    .sort((a, b) => a.disc - b.disc || a.part - b.part || a.file.path.localeCompare(b.file.path))
    .map((s) => ({
      path: s.file.path,
      disc: s.disc,
      part: s.part,
      durationSeconds: s.file.durationSeconds ?? null,
      title: s.file.title ?? null,
      evidence: s.evidence,
    }));

  // 5) missing-part detection: gaps within each disc + short count vs provider/N-of-M evidence
  const missing: ResolveResult["missing"] = [];
  const byDisc = new Map<number, { nums: Set<number>; max: number }>();
  for (const part of parts) {
    const group = byDisc.get(part.disc) ?? { nums: new Set<number>(), max: 0 };
    group.nums.add(part.part);
    group.max = Math.max(group.max, part.part);
    byDisc.set(part.disc, group);
  }
  expectedPartCount ??= evidenceTotal;
  const shortCount = Math.max(0, (expectedPartCount ?? 0) - parts.length);
  let missingCount = shortCount;
  for (const { nums, max } of byDisc.values()) missingCount += max - nums.size;
  // Count the entire cross-disc expansion before allocating rows the importer would persist.
  if (missingCount > MAX_AUDIOBOOK_MISSING_PARTS)
    return review(
      "Audiobook missing-part evidence exceeds the supported limit; review the source set."
    );
  const discs = [...byDisc.keys()].sort((a, b) => a - b);
  for (const disc of discs) {
    const { nums, max } = byDisc.get(disc)!;
    for (let n = 1; n <= max; n++) {
      if (!nums.has(n)) missing.push({ disc, part: n, reason: "gap in part sequence" });
    }
  }
  if (expectedPartCount != null && parts.length < expectedPartCount) {
    for (let n = parts.length + 1; n <= expectedPartCount; n++)
      missing.push({
        disc: discs.at(-1) ?? 1,
        part: n,
        reason: "fewer files than expected part count",
      });
  }

  // 6) completeness: measured total vs expected timeline (tolerant band)
  const durations = parts.map((p) => p.durationSeconds).filter((d): d is number => d != null);
  const totalDurationSeconds =
    durations.length === parts.length && parts.length > 0
      ? durations.reduce((a, b) => a + b, 0)
      : null;
  let durationOk = true;
  if (opts.expectedTotalDurationSeconds != null && totalDurationSeconds != null) {
    const tolerance = Math.max(120, opts.expectedTotalDurationSeconds * 0.03);
    if (Math.abs(totalDurationSeconds - opts.expectedTotalDurationSeconds) > tolerance) {
      durationOk = false;
      warnings.push(
        `total duration ${Math.round(totalDurationSeconds)}s deviates from expected ${opts.expectedTotalDurationSeconds}s`
      );
    }
  }

  const complete =
    missing.length === 0 && duplicates.length === 0 && ambiguous.length === 0 && durationOk;
  return {
    parts,
    missing,
    duplicates,
    ambiguous,
    totalDurationSeconds,
    expectedPartCount,
    complete,
    warnings,
  };
}
