/**
 * OM099: what a game file's format is, read from its extension: the short name and whether it is a
 * compressed image, a plain disc image, a cartridge dump or an archive. Unknown extensions say nothing.
 */
export type GameFileKind = "compressedDisc" | "disc" | "cartridge" | "archive" | "package" | "cue";

const FORMATS: Record<string, GameFileKind> = {
  chd: "compressedDisc",
  rvz: "compressedDisc",
  cso: "compressedDisc",
  zso: "compressedDisc",
  pbp: "compressedDisc",
  wbfs: "compressedDisc",
  iso: "disc",
  bin: "disc",
  img: "disc",
  gcm: "disc",
  cue: "cue",
  gdi: "cue",
  nds: "cartridge",
  "3ds": "cartridge",
  gba: "cartridge",
  gbc: "cartridge",
  gb: "cartridge",
  nes: "cartridge",
  sfc: "cartridge",
  smc: "cartridge",
  n64: "cartridge",
  z64: "cartridge",
  v64: "cartridge",
  md: "cartridge",
  gen: "cartridge",
  sms: "cartridge",
  gg: "cartridge",
  zip: "archive",
  "7z": "archive",
  rar: "archive",
  nsp: "package",
  xci: "cartridge",
  pkg: "package",
  vpk: "package",
};

export function gameFileFormat(path: string | null | undefined): { name: string; kind: GameFileKind } | null {
  if (!path) return null;
  const file = path.split(/[\\/]/).pop() ?? "";
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = file.slice(dot + 1).toLowerCase();
  const kind = FORMATS[extension];
  return kind ? { name: extension.toUpperCase(), kind } : null;
}
