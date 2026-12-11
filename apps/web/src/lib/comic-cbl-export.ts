/**
 * OM074: export a comic reading list as a ComicBookList (.cbl) file, the XML format readers such as
 * Komga, Kavita and ComicRack import. Every member keeps its recorded series and issue number; the
 * linked library issue's own series title wins when the link is valid.
 */
export interface CblMember {
  position: number;
  seriesTitle: string;
  issueIdentifier: string;
  linkedIssue: { state: "valid" | "invalid"; seriesTitle: string | null; issueIdentifier: string | null } | null;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildCbl(name: string, members: readonly CblMember[]): string {
  const books = [...members]
    .sort((a, b) => a.position - b.position)
    .map((member) => {
      const linked = member.linkedIssue?.state === "valid" ? member.linkedIssue : null;
      const series = linked?.seriesTitle ?? member.seriesTitle;
      const number = linked?.issueIdentifier ?? member.issueIdentifier;
      return `    <Book Series="${escapeXml(series)}" Number="${escapeXml(number)}" />`;
    });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ReadingList xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    `  <Name>${escapeXml(name)}</Name>`,
    "  <Books>",
    ...books,
    "  </Books>",
    "</ReadingList>",
    "",
  ].join("\n");
}

/** A safe file name for the download: letters, digits, spaces and dashes only. */
export function cblFileName(name: string): string {
  const base = name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().replace(/\s+/g, " ").slice(0, 80);
  return `${base || "reading-list"}.cbl`;
}

/** Reads every member page in order, bounded, through the given page reader. */
export async function collectCblMembers<T extends CblMember>(
  readPage: (offset: number) => Promise<{ items: T[]; pagination: { limit: number; hasMore: boolean } }>,
  maxMembers = 5_000
): Promise<{ members: T[]; truncated: boolean }> {
  const members: T[] = [];
  let offset = 0;
  for (;;) {
    const page = await readPage(offset);
    members.push(...page.items);
    if (!page.pagination.hasMore) return { members, truncated: false };
    if (members.length >= maxMembers) return { members: members.slice(0, maxMembers), truncated: true };
    offset += page.pagination.limit;
  }
}
