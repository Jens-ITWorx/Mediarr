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
/** GoodTools writes one or more region letters in a single group: "(U)", "(UE)", "(JUE)". */
const REGION_LETTERS: Readonly<Record<string, string>> = { J: "Japan", U: "USA", E: "Europe" };
const SINGLE_REGION_LETTERS: Readonly<Record<string, string>> = {
  F: "France", G: "Germany", I: "Italy", S: "Spain",
};
const LANGUAGE = /^[A-Z][a-z](?:-[A-Z][A-Za-z])?$/;

function isRegionGroup(inner: string): string[] | null {
  if (/^[JUE]{1,3}$/.test(inner) && new Set(inner).size === inner.length)
    return [...inner].map((letter) => REGION_LETTERS[letter]!);
  if (SINGLE_REGION_LETTERS[inner]) return [SINGLE_REGION_LETTERS[inner]];
  const parts = inner.split(/\s*,\s*/);
  return parts.length > 0 && parts.every((part) => REGIONS.has(part.toLowerCase())) ? parts : null;
}

function isLanguageGroup(inner: string): string[] | null {
  const parts = inner.split(/\s*,\s*/);
  return parts.length > 0 && parts.every((part) => LANGUAGE.test(part)) ? parts : null;
}

/** "Legend of Zelda, The - The Minish Cap" reads "The Legend of Zelda - The Minish Cap". */
function readableTitle(value: string): string {
  let title = value;
  // Scene names replace every space: "Tropico_6_Tropican_Shores_v22.1225-Razor1911".
  if (!/\s/.test(title) && title.includes("_"))
    title = title.replace(/_v\d[\w.]*(?:-[A-Za-z0-9]+)?$/, "").replace(/_+/g, " ");
  return title
    .replace(/[™®©]/g, "")
    .replace(/([\p{L}\p{N}!?.])- (?=\S)/gu, "$1 - ")
    .replace(/^([^,]+), (The|A|An)(?= - |$)/, "$2 $1")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SwitchContent {
  /** The base game's title id; the same for a game, its updates and its DLC. */
  baseTitleId: string;
  titleId: string;
  kind: "base" | "update" | "dlc";
  /** The version number as the file name writes it, e.g. 1769472; null when absent. */
  version: number | null;
}

/**
 * Nintendo Switch files carry a title id: "Name [01006F8002326800][v1769472]". The base game ends
 * in 000, its update in 800 and its DLC uses the next 4096 ids, so all three share one base id.
 */
export function parseSwitchContent(name: string): SwitchContent | null {
  const match = /\[(01[0-9A-F]{14})\]/i.exec(name);
  if (!match) return null;
  const titleId = match[1]!.toUpperCase();
  const base = BigInt(`0x${titleId}`) & ~0x1fffn;
  const offset = BigInt(`0x${titleId}`) - base;
  const version = /\[v(\d{1,10})\]/i.exec(name);
  return {
    baseTitleId: base.toString(16).toUpperCase().padStart(16, "0"),
    titleId,
    kind: offset === 0n ? "base" : offset === 0x800n ? "update" : "dlc",
    version: version ? Number(version[1]) : null,
  };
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
  const title = readableTitle(rest);
  if (!title) return { title: original, releaseNumber: null, regions: [], languages: [], tags: [] };
  return { title, releaseNumber, regions, languages, tags };
}

/**
 * One ROM file read as an edition of a game: its region, revision and disc number, and the key
 * that the other regions, revisions and discs of the same game share. "Final Fantasy VII (Europe)
 * (Disc 2)" and "Final Fantasy VII (USA) (Rev 1) (Disc 1)" are two editions of one game, not two
 * games and not duplicates of each other. Pure and local, like parseGameName.
 */
export interface RomEdition {
  /** The name without its revision and disc groups; the region stays ("Game (USA)"). */
  title: string;
  /** Equal for every region, language, revision, disc and dump flag of one game. */
  groupKey: string;
  /** The literal base name before any group, for a cheap candidate search ("Game"). */
  baseName: string;
  /** "USA", "Japan, USA"; null when the name carries no region. */
  region: string | null;
  /** "Rev 1", "v1.1"; null when the name carries no revision. */
  revision: string | null;
  /** 1 for "(Disc 1)", "(Disc 1 of 2)", "(CD1)"; null when the name is not one disc of a set. */
  discNumber: number | null;
}

const DISC = /^(?:disc|disk|cd)\s*(\d{1,2})(?:\s*of\s*\d{1,2})?$/i;
const REVISION = /^(?:rev(?:ision)?\s+[0-9a-z][\w.]*|rev\d[\w.]*|v\d+(?:\.\d+)*[a-z]?|version\s*\d+(?:\.\d+)*)$/i;

export function parseRomEdition(raw: string): RomEdition {
  const original = raw.trim();
  let rest = original;
  const numbered = /^(\d{3,5})\s+-\s+(.+)$/.exec(rest);
  if (numbered) rest = numbered[2]!;
  const regions: string[] = [];
  const kept: string[] = [];
  let revision: string | null = null;
  let discNumber: number | null = null;
  // Groups that make an edition (revision, disc) leave the stored title; the region stays in it.
  const editionGroups: string[] = [];
  for (;;) {
    const group = /\s*([([])([^()[\]]*)[)\]]\s*$/.exec(rest);
    if (!group || group.index === 0) break;
    const inner = group[2]!.trim();
    const paren = group[1] === "(";
    const region = paren ? isRegionGroup(inner) : null;
    const disc = paren ? DISC.exec(inner) : null;
    if (region) regions.unshift(...region);
    else if (disc) {
      discNumber ??= Number(disc[1]);
      editionGroups.push(group[0]);
    } else if (paren && REVISION.test(inner)) {
      revision ??= inner;
      editionGroups.push(group[0]);
    } else if (paren && inner && !isLanguageGroup(inner)) kept.unshift(inner.toLowerCase());
    // [..] dump flags and serials ("[!]", "[b1]", "[SLUS-00594]") describe the copy, not the game
    rest = rest.slice(0, group.index);
  }
  const baseName = rest.trim();
  const readable = readableTitle(baseName);
  if (!readable || discNumber === 0) {
    return {
      title: original,
      groupKey: original.toLowerCase(),
      baseName: original,
      region: null,
      revision: null,
      discNumber: null,
    };
  }
  let title = original;
  for (const group of editionGroups) title = title.replace(group, " ");
  title = title.replace(/\s+/g, " ").trim();
  return {
    title,
    groupKey: [readable.toLowerCase(), ...kept].join(" | "),
    baseName,
    region: regions.length ? regions.join(", ") : null,
    revision,
    discNumber,
  };
}
