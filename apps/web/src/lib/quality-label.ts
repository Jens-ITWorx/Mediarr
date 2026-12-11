/**
 * VI121: one way to write a quality everywhere — resolution then source ("1080p WEB", "2160p
 * Blu-ray Remux") — whatever the stored name looks like ("WEBRip-1080p", "Bluray-2160p Remux",
 * "HDTV-720p"). A name without a recognisable resolution or source is shown as it was stored.
 */
const SOURCES: [RegExp, string][] = [
  [/remux/i, "Remux"],
  [/blu-?ray|bdrip|brrip/i, "Blu-ray"],
  [/web[-\s]?dl|webrip|\bweb\b/i, "WEB"],
  [/hdtv/i, "TV"],
  [/dvd/i, "DVD"],
  [/sdtv/i, "TV"],
];

export function qualityLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;
  const resolution = /(2160|1080|720|576|480)p?/i.exec(value)?.[1] ?? (/\b(4k|uhd)\b/i.test(value) ? "2160" : null);
  const sources = SOURCES.filter(([pattern]) => pattern.test(value)).map(([, label]) => label);
  // "Blu-ray Remux" reads as one source; a remux without a disc source is still a remux
  const source = sources.includes("Remux") ? (sources.includes("Blu-ray") ? "Blu-ray Remux" : "Remux") : sources[0] ?? null;
  if (!resolution && !source) return value;
  return [resolution ? `${resolution}p` : null, source].filter(Boolean).join(" ");
}
