/**
 * MA090: a `lang` value for text in another language (an original title), so a screen reader
 * pronounces "Le Fabuleux Destin d'Amélie Poulain" in French. Only well-formed ISO 639 codes
 * (optionally with a region) pass; anything else leaves the page language in charge.
 */
export function langAttribute(code: string | null | undefined): string | undefined {
  const value = code?.trim() ?? "";
  const match = /^([a-z]{2,3})(?:[-_]([a-z]{2}))?$/i.exec(value);
  if (!match) return undefined;
  return match[2] ? `${match[1]!.toLowerCase()}-${match[2].toUpperCase()}` : match[1]!.toLowerCase();
}