import { isMusicAudioExtension } from "@mediarr/contracts";

/** Audio container suffixes are never track-number or title evidence (mp3 is not track 3). */
export function musicAudioFilenameStem(basename: string): string {
  const dot = basename.lastIndexOf(".");
  return dot > 0 && isMusicAudioExtension(basename.slice(dot + 1))
    ? basename.slice(0, dot)
    : basename;
}

/** Filename claims constrain matching; they never replace probed audio or canonical identity. */
export function musicFilenameEvidence(filename: string): {
  basename: string;
  discNumber: number | null;
  conflict: boolean;
} {
  const parts = filename.replace(/\\/g, "/").split("/");
  let basename = parts.pop() ?? "";
  const discs = new Set<number>();
  for (const part of parts) {
    const marker = /^(?:cd|disc|disk)\s*0*(\d+)$/i.exec(part.trim());
    if (marker) discs.add(Number(marker[1]));
  }
  const prefix = /^(?:cd|disc|disk)\s*0*(\d+)(?:\s*[-_.]\s*|\s+)/i.exec(basename);
  if (prefix) {
    discs.add(Number(prefix[1]));
    basename = basename.slice(prefix[0].length);
  }
  return {
    basename,
    discNumber: discs.size === 1 ? [...discs][0]! : null,
    conflict: discs.size > 1 || [...discs].some((disc) => !Number.isSafeInteger(disc) || disc < 1),
  };
}

/** Resolve only negative disc constraints, never remote paths into host paths. */
export function musicRemoteDiscConstraints(
  serialized: string,
  localBasenames: string[],
  expectedVersion: 2 | 3 | 4 = 2
): Map<string, number> {
  const unavailable = () =>
    new Error("Saved Music file evidence is unavailable or ambiguous; review the transfer");
  if (serialized.length > 24_000_000 || localBasenames.length > 5000) throw unavailable();
  const stored = JSON.parse(serialized) as {
    version?: unknown;
    candidate?: { files?: unknown };
  } | null;
  const files = stored?.candidate?.files;
  if (stored?.version !== expectedVersion || !Array.isArray(files) || files.length > 5000)
    throw unavailable();
  const remote = new Map<string, ReturnType<typeof musicFilenameEvidence>[]>();
  let hasDiscClaims = false;
  for (const file of files as unknown[]) {
    if (!file || typeof file !== "object") throw unavailable();
    const entry = file as { filename?: unknown; extension?: unknown };
    if (
      typeof entry.filename !== "string" ||
      !entry.filename ||
      entry.filename.length > 4096 ||
      /[\u0000-\u001f\u007f-\u009f]/.test(entry.filename)
    )
      throw unavailable();
    if (typeof entry.extension !== "string" || !isMusicAudioExtension(entry.extension)) continue;
    const evidence = musicFilenameEvidence(entry.filename);
    hasDiscClaims ||= evidence.discNumber !== null || evidence.conflict;
    const basename = entry.filename.replace(/\\/g, "/").split("/").at(-1)!;
    const matches = remote.get(basename) ?? [];
    matches.push(evidence);
    remote.set(basename, matches);
  }
  const constraints = new Map<string, number>();
  if (!hasDiscClaims) return constraints;
  if (new Set(localBasenames).size !== localBasenames.length) throw unavailable();
  for (const basename of localBasenames) {
    const matches = remote.get(basename);
    if (!matches || matches.length !== 1 || matches[0]!.conflict) throw unavailable();
    const disc = matches[0]!.discNumber;
    if (disc !== null) constraints.set(basename, disc);
  }
  return constraints;
}

/** Unicode-aware whole phrase evidence; punctuation separates tokens, never creates substring hits. */
export function normalizedMusicPhrase(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
export function musicPhraseHit(value: string, canonical: string): boolean {
  const phrase = normalizedMusicPhrase(canonical);
  return !!phrase && ` ${normalizedMusicPhrase(value)} `.includes(` ${phrase} `);
}
