/**
 * OM041: recognise an omnibus ("Books 1-3", "Delen 1 t/m 3", "Trilogy (1–3)") from its title, so a
 * series overview can count the parts it contains. Deliberately conservative: a bare number range
 * without a volume word, an omnibus word or a "#" is not treated as an omnibus.
 */
export interface OmnibusRange {
  from: number;
  to: number;
}

const VOLUME_WORDS =
  "books?|volumes?|vols?\\.?|parts?|novels?|boeken|boek|delen|deel|banden|band|tomes?|tomos?|bände|bücher|livres?";
const OMNIBUS_WORDS = "omnibus|trilogy|trilogie|tetralogy|collection|box ?set|boxset|verzameld|verzamelbundel|bundel|sammelband";
const RANGE = "(\\d{1,3})\\s*(?:-|–|—|to|t/m|tot en met|through|thru|bis|à|a)\\s*(\\d{1,3})";

const withVolumeWord = new RegExp(`(?:${VOLUME_WORDS})\\s*#?\\s*${RANGE}`, "i");
const withHash = new RegExp(`#\\s*${RANGE}`, "i");
const bareRange = new RegExp(`(?:^|[\\s(\\[])${RANGE}(?:$|[\\s)\\]])`, "i");
const omnibusWord = new RegExp(`\\b(?:${OMNIBUS_WORDS})\\b`, "i");

export function omnibusRange(title: string | null | undefined): OmnibusRange | null {
  if (!title) return null;
  const match = withVolumeWord.exec(title) ?? withHash.exec(title) ?? (omnibusWord.test(title) ? bareRange.exec(title) : null);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2]);
  // A range must contain at least two parts and stay plausible (no "1-100" anthology numbering).
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to - from > 20) return null;
  return { from, to };
}

export interface SeriesCoverageWork {
  identityId: string;
  title: string;
  seriesPosition: number | null;
}

export interface SeriesCoverage {
  /** Whole positions present as their own work or inside an omnibus, ascending. */
  positions: number[];
  /** Positions only present through an omnibus. */
  viaOmnibus: number[];
  /** Per work id: the omnibus range it contains. */
  ranges: Map<string, OmnibusRange>;
  /** Per work id: the omnibus works that also contain its position. */
  coveredBy: Map<string, SeriesCoverageWork[]>;
}

export function seriesCoverage(works: readonly SeriesCoverageWork[]): SeriesCoverage {
  const own = new Set<number>();
  const ranges = new Map<string, OmnibusRange>();
  for (const work of works) {
    const range = omnibusRange(work.title);
    if (range) ranges.set(work.identityId, range);
    else if (work.seriesPosition !== null && Number.isInteger(work.seriesPosition)) own.add(work.seriesPosition);
  }
  const fromOmnibus = new Set<number>();
  for (const range of ranges.values()) for (let n = range.from; n <= range.to; n++) fromOmnibus.add(n);
  const coveredBy = new Map<string, SeriesCoverageWork[]>();
  for (const work of works) {
    if (ranges.has(work.identityId) || work.seriesPosition === null) continue;
    const position = work.seriesPosition;
    const holders = works.filter((other) => {
      const range = ranges.get(other.identityId);
      return range !== undefined && position >= range.from && position <= range.to;
    });
    if (holders.length > 0) coveredBy.set(work.identityId, holders);
  }
  const positions = [...new Set([...own, ...fromOmnibus])].sort((a, b) => a - b);
  const viaOmnibus = [...fromOmnibus].filter((n) => !own.has(n)).sort((a, b) => a - b);
  return { positions, viaOmnibus, ranges, coveredBy };
}

/** "1–3, 5" for a sorted list of whole positions. */
export function formatPositions(positions: readonly number[]): string {
  const parts: string[] = [];
  let start: number | null = null;
  let prev: number | null = null;
  for (const n of positions) {
    if (start !== null && prev !== null && n === prev + 1) {
      prev = n;
      continue;
    }
    if (start !== null && prev !== null) parts.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = n;
    prev = n;
  }
  if (start !== null && prev !== null) parts.push(start === prev ? `${start}` : `${start}–${prev}`);
  return parts.join(", ");
}
