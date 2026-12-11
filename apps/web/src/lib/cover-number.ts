/**
 * VI047: a comic issue without a cover is found by its number, not its title. A title in the usual
 * "Series #36" shape (or an explicit issue number) splits into the number, drawn large on the
 * placeholder, and the series name, drawn small beneath it. Anything else keeps the title cover.
 */
export interface CoverNumber {
  number: string;
  series: string;
}

const ISSUE_TITLE = /^(.+?)\s*#\s*([0-9]+(?:\.[0-9]+)?[a-z]?|[0-9]*½)\s*$/i;

export function coverNumber(
  title: string,
  explicit?: string | null | undefined
): CoverNumber | null {
  const given = explicit?.trim().replace(/^#/, "");
  if (given) {
    const match = ISSUE_TITLE.exec(title);
    return { number: `#${given}`, series: match?.[1]?.trim() || title.trim() };
  }
  const match = ISSUE_TITLE.exec(title.trim());
  if (!match || !match[1]?.trim()) return null;
  return { number: `#${match[2]}`, series: match[1].trim() };
}
