/** ST113 — the server's component list, read defensively; anything unknown stays null. */
export interface ComponentVersion {
  key: "yt-dlp" | "indexer-definitions" | "tdarr";
  name: string | null;
  version: string | null;
  source: "updated" | "previous" | "bundled" | null;
  count: number | null;
  date: string | null;
}

const KEYS = new Set(["yt-dlp", "indexer-definitions", "tdarr"]);
const SOURCES = new Set(["updated", "previous", "bundled"]);
const str = (value: unknown) => (typeof value === "string" ? value : null);

export function readComponentVersions(body: unknown): ComponentVersion[] {
  const list = (body as { components?: unknown } | null)?.components;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw: unknown) => {
    const row = raw as Record<string, unknown> | null;
    if (!row || typeof row.key !== "string" || !KEYS.has(row.key)) return [];
    const source = str(row.source);
    return [
      {
        key: row.key as ComponentVersion["key"],
        name: str(row.name),
        version: str(row.version),
        source: source && SOURCES.has(source) ? (source as ComponentVersion["source"]) : null,
        count: typeof row.count === "number" && Number.isInteger(row.count) && row.count >= 0 ? row.count : null,
        date: str(row.date),
      },
    ];
  });
}
