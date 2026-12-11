/**
 * OM104/VI049: a monochrome glyph for a game platform beside its short name: a computer, a
 * handheld or a home console. Brand logos are not used; an unknown platform gets the console glyph.
 */
const COMPUTER = /^(pc|windows|win|dos|mac|macos|linux|amiga|c64|commodore|msx|zx|atari\s?st)\b/i;
const HANDHELD = /^(nds|ds|3ds|n3ds|gb|gbc|gba|game\s?boy|psp|vita|psv|ps\s?vita|switch|nsw|steam\s?deck|gg|game\s?gear|lynx|ngp|wonderswan|ws)\b/i;

export function platformGlyph(platform: string | null | undefined): string {
  const name = (platform ?? "").trim();
  if (COMPUTER.test(name)) return "computer";
  if (HANDHELD.test(name)) return "stay_current_landscape";
  return "sports_esports";
}
