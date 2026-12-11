/**
 * SN104: each person gets a round initial in a fixed colour, the same everywhere (sidebar,
 * Activity). The colour comes from the name, never the brass accent, so it never reads as a state;
 * it sits on the ring only, the letters stay in ink for contrast.
 */
export const AVATAR_TONES = [
  "border-domain-movie",
  "border-domain-episode",
  "border-domain-comic",
  "border-domain-podcast",
  "border-domain-audiobook",
] as const;

export function initials(name: string): string {
  const words = name.trim().split(/[\s._-]+/u).filter(Boolean);
  if (words.length === 0) return "?";
  const letters = words.length === 1 ? [...words[0]!].slice(0, 2) : [[...words[0]!][0]!, [...words[words.length - 1]!][0]!];
  return letters.join("").toLocaleUpperCase();
}

/** A stable tone per name: the same person always gets the same colour. */
export function avatarTone(name: string): (typeof AVATAR_TONES)[number] {
  let hash = 0;
  for (const char of name.trim().toLowerCase()) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return AVATAR_TONES[hash % AVATAR_TONES.length]!;
}