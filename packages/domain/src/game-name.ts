/**
 * AU-J01: ROM and game folder names follow the No-Intro/GoodTools habit of packing the release
 * number, regions, languages and dump flags into the name: "0002 - Need for Speed - Underground 2
 * (USA) (En,Fr,De,Es,It) [!]". People look for the title; the rest belongs in its own fields.
 * Pure and local: no data source is consulted, and an unrecognised name is returned unchanged.
 */
export interface ParsedGameName {
  /** The readable title, e.g. "Need for Speed - Underground 2". */
  title: string;
  /** A leading release number from a numbered set ("0002"), if any. */
  releaseNumber: string | null;
  /** Regions in the name ("USA", "Europe"), in order. */
  regions: string[];
  /** Language codes in the name ("En", "Fr"), in order. */
  languages: string[];
  /** Other tags kept for the edition: revisions, discs, dump flags ("Rev 1", "Disc 2", "!"). */
  tags: string[];
}

const REGIONS = new Set([
  "usa", "europe", "japan", "world", "asia", "australia", "brazil", "canada", "china", "france",
  "germany", "hong kong", "italy", "korea", "netherlands", "spain", "sweden", "uk", "taiwan",
  "russia", "scandinavia", "latin america", "unknown",
]);
const LANGUAGE = /^[A-Z][a-z](?:-[A-Z][A-Za-z])?$/;

function isRegionGroup(inner: string): string[] | null {
  const parts = inner.split(/\s*,\s*/);
  return parts.length > 0 && parts.every((part) => REGIONS.has(part.toLowerCase())) ? parts : null;
}

function isLanguageGroup(inner: string): string[] | null {
  const parts = inner.split(/\s*,\s*/);
  return parts.length > 0 && parts.every((part) => LANGUAGE.test(part)) ? parts : null;
}

export function parseGameName(raw: string): ParsedGameName {
  const original = raw.trim();
  let rest = original;
  let releaseNumber: string | null = null;
  const numbered = /^(\d{3,5})\s+-\s+(.+)$/.exec(rest);
  if (numbered) {
    releaseNumber = numbered[1]!;
    rest = numbered[2]!;
  }
  const regions: string[] = [];
  const languages: string[] = [];
  const tags: string[] = [];
  // Strip trailing (...) and [...] groups one at a time, right to left.
  for (;;) {
    const group = /\s*([([])([^()[\]]*)[)\]]\s*$/.exec(rest);
    if (!group || group.index === 0) break;
    const inner = group[2]!.trim();
    const region = group[1] === "(" ? isRegionGroup(inner) : null;
    const language = group[1] === "(" && !region ? isLanguageGroup(inner) : null;
    if (region) regions.unshift(...region);
    else if (language) languages.unshift(...language);
    else if (inner) tags.unshift(inner);
    rest = rest.slice(0, group.index);
  }
  const title = rest.trim();
  if (!title) return { title: original, releaseNumber: null, regions: [], languages: [], tags: [] };
  return { title, releaseNumber, regions, languages, tags };
}
