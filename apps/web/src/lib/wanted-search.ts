const DOMAINS = [
  "movie",
  "series",
  "music",
  "book",
  "audiobook",
  "comic",
  "podcast",
  "creator",
  "game",
];
export interface WantedSearch {
  state?: "missing" | "cutoff" | undefined;
  domain?: string | undefined;
  q?: string | undefined;
  cursor?: string | undefined;
  /** FS117: longest-missing order; Missing state only (cutoff rows are not missing). */
  sortBy?: "missingSince" | undefined;
}
/** Default cursors are `domain:id`; FS117 longest-missing cursors prefix the date: `YYYY-MM-DD|domain:id`. */
const CURSOR = /^(?:\d{4}-\d{2}-\d{2}\|)?[a-z]+:[a-zA-Z0-9-]{1,80}$/;
export function parseWantedSearch(raw: Record<string, unknown>): WantedSearch {
  return {
    ...(raw.state === "cutoff" ? { state: "cutoff" as const } : {}),
    ...(typeof raw.domain === "string" && DOMAINS.includes(raw.domain)
      ? { domain: raw.domain }
      : {}),
    ...(typeof raw.q === "string" && raw.q.trim() ? { q: raw.q.trim().slice(0, 200) } : {}),
    ...(typeof raw.cursor === "string" && CURSOR.test(raw.cursor)
      ? { cursor: raw.cursor }
      : {}),
    ...(raw.sortBy === "missingSince" && raw.state !== "cutoff" ? { sortBy: "missingSince" as const } : {}),
  };
}
