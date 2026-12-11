/** OM097: the game facts the server keeps from a reviewed IGDB match. */
export interface GameInfo {
  summary: string | null;
  genres: string[];
  developers: string[];
  year: number | null;
}

/** Reads the detail payload's `info` defensively; older servers send nothing. */
export function readGameInfo(value: unknown): GameInfo | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const strings = (list: unknown) =>
    Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
  const info: GameInfo = {
    summary: typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : null,
    genres: strings(raw.genres),
    developers: strings(raw.developers),
    year: typeof raw.year === "number" && Number.isInteger(raw.year) ? raw.year : null,
  };
  return info.summary || info.genres.length || info.developers.length || info.year !== null ? info : null;
}

/** One facts line: genres, developers and year, each only when known. */
export function gameInfoFacts(info: GameInfo): { label: "genre" | "developer" | "year"; value: string }[] {
  const facts: { label: "genre" | "developer" | "year"; value: string }[] = [];
  if (info.genres.length) facts.push({ label: "genre", value: info.genres.join(", ") });
  if (info.developers.length) facts.push({ label: "developer", value: info.developers.join(", ") });
  if (info.year !== null) facts.push({ label: "year", value: String(info.year) });
  return facts;
}
