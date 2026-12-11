/**
 * SN106: links between the book and the audiobook of the same work. Only well-formed ids become
 * links (never a guessed one); anything else yields none.
 */
const ID = /^[A-Za-z0-9-]{1,64}$/;

export function crossFormatLinks(kind: "audiobook" | "book", value: unknown): { href: string }[] {
  if (kind === "audiobook") {
    if (!Array.isArray(value)) return [];
    return value
      .map((entry) => (entry && typeof entry === "object" ? (entry as { id?: unknown }).id : null))
      .filter((id): id is string => typeof id === "string" && ID.test(id))
      .slice(0, 5)
      .map((id) => ({ href: `/audiobooks/${encodeURIComponent(id)}` }));
  }
  const workId = value && typeof value === "object" ? (value as { workId?: unknown }).workId : null;
  return typeof workId === "string" && ID.test(workId) ? [{ href: `/books/${encodeURIComponent(workId)}` }] : [];
}
