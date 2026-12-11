/**
 * OM092 — parse a Logiqx XML DAT (the format No-Intro and Redump publish). Deliberately small and
 * dependency-free: only the header and `<rom>` attributes are read, entities are decoded, and
 * anything else is ignored. A DAT is data the operator supplies; nothing in it is executed.
 */
export interface ParsedDatRom {
  gameName: string;
  romName: string;
  sizeBytes: number | null;
  crc32: string | null;
  md5: string | null;
  sha1: string | null;
}

export interface ParsedDat {
  name: string;
  description: string | null;
  version: string | null;
  source: "no-intro" | "redump" | "other";
  roms: ParsedDatRom[];
}

export const MAX_DAT_ROMS = 500_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g))
    result[match[1]!.toLowerCase()] = decodeXml(match[3] ?? match[4] ?? "");
  return result;
}

function headerText(header: string, element: string): string | null {
  const match = header.match(new RegExp(`<${element}>([\\s\\S]*?)</${element}>`, "i"));
  const value = match ? decodeXml(match[1]!.trim()) : "";
  return value ? value.slice(0, 500) : null;
}

const hex = (value: string | undefined, length: number): string | null => {
  const clean = value?.trim().toLowerCase();
  return clean && new RegExp(`^[0-9a-f]{${length}}$`).test(clean) ? clean : null;
};

export class DatParseError extends Error {}

/** Throws DatParseError for anything that is not a usable Logiqx DAT. */
export function parseLogiqxDat(xml: string): ParsedDat {
  if (!/<datafile[\s>]/i.test(xml)) throw new DatParseError("not-logiqx");
  const header = xml.match(/<header>([\s\S]*?)<\/header>/i)?.[1] ?? "";
  const name = headerText(header, "name");
  if (!name) throw new DatParseError("no-name");
  const homepage = `${headerText(header, "homepage") ?? ""} ${headerText(header, "url") ?? ""} ${name} ${headerText(header, "description") ?? ""}`.toLowerCase();
  const source = homepage.includes("no-intro") ? "no-intro" : homepage.includes("redump") ? "redump" : "other";
  const roms: ParsedDatRom[] = [];
  for (const game of xml.matchAll(/<(game|machine)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const gameName = attributes(game[2]!).name;
    if (!gameName) continue;
    for (const rom of game[3]!.matchAll(/<rom\b([^>]*?)\/?>/gi)) {
      const attrs = attributes(rom[1]!);
      if (!attrs.name) continue;
      const size = attrs.size && /^\d+$/.test(attrs.size) ? Number(attrs.size) : null;
      const entry: ParsedDatRom = {
        gameName: gameName.slice(0, 500),
        romName: attrs.name.slice(0, 500),
        sizeBytes: size !== null && Number.isSafeInteger(size) ? size : null,
        crc32: hex(attrs.crc, 8),
        md5: hex(attrs.md5, 32),
        sha1: hex(attrs.sha1, 40),
      };
      if (!entry.crc32 && !entry.sha1) continue;
      roms.push(entry);
      if (roms.length > MAX_DAT_ROMS) throw new DatParseError("too-large");
    }
  }
  if (roms.length === 0) throw new DatParseError("no-roms");
  return {
    name: name.slice(0, 300),
    description: headerText(header, "description"),
    version: headerText(header, "version"),
    source,
    roms,
  };
}

export type DumpStatus = "verified" | "mismatch" | "unknown";

export interface DumpMatch {
  status: DumpStatus;
  datName: string | null;
  gameName: string | null;
  romName: string | null;
}

export interface DatRomRow {
  dat_name: string;
  game_name: string;
  rom_name: string;
  size_bytes: number | null;
  crc32: string | null;
  sha1: string | null;
}

/**
 * Judge one file against candidate DAT rows (those sharing its SHA-1, its CRC32 or its file name).
 * Verified: SHA-1 equal, or CRC32 and size equal where the DAT has no SHA-1. Mismatch: a DAT
 * entry has this exact file name but different hashes. Otherwise unknown.
 */
export function judgeDump(
  file: { name: string; sizeBytes: number; crc32: string | null; sha1: string | null },
  candidates: readonly DatRomRow[]
): DumpMatch {
  const exact = candidates.find(
    (row) =>
      (row.sha1 && file.sha1 && row.sha1 === file.sha1) ||
      (!row.sha1 && row.crc32 && file.crc32 && row.crc32 === file.crc32 && Number(row.size_bytes) === file.sizeBytes)
  );
  if (exact) return { status: "verified", datName: exact.dat_name, gameName: exact.game_name, romName: exact.rom_name };
  const lower = file.name.toLowerCase();
  const named = candidates.find((row) => row.rom_name.toLowerCase() === lower);
  if (named) return { status: "mismatch", datName: named.dat_name, gameName: named.game_name, romName: named.rom_name };
  return { status: "unknown", datName: null, gameName: null, romName: null };
}
