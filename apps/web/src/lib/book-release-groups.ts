import { BOOK_FORMATS } from "./book-format-policy.js";

/** Group the engine's recorded release claims, never infer a file format from its title. */
export function bookReleaseFormat(evidence: Record<string, unknown> | undefined): string | null {
  const formats = evidence?.["releaseFormats"];
  if (!Array.isArray(formats) || !formats.length || formats.length > BOOK_FORMATS.length ||
      !formats.every((format): format is (typeof BOOK_FORMATS)[number] =>
        typeof format === "string" && BOOK_FORMATS.some(known => known === format))) return null;
  return BOOK_FORMATS.filter(format => formats.includes(format)).join(" / ").toUpperCase();
}

export function groupBookReleases<T extends { evidence?: Record<string, unknown> }>(
  candidates: readonly T[], desiredFormat: string,
): Array<{ format: string | null; desired: boolean; candidates: T[] }> {
  const groups = new Map<string | null, { format: string | null; desired: boolean; candidates: T[] }>();
  const desired = BOOK_FORMATS.find(format => format === desiredFormat)?.toUpperCase();
  for (const candidate of candidates) {
    const format = bookReleaseFormat(candidate.evidence);
    const group = groups.get(format) ?? {
      format,
      desired: desired !== undefined && format !== null && format.split(" / ").includes(desired),
      candidates: [],
    };
    group.candidates.push(candidate);
    groups.set(format, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.desired) - Number(a.desired) ||
    Number(a.format === null) - Number(b.format === null) || (a.format ?? "").localeCompare(b.format ?? ""));
}
