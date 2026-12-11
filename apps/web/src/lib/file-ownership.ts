/**
 * VI029 — the ownership seal on a library file row. The server reads the Ownership Graph; the client
 * only parses what it was given and fails closed: anything missing or unrecognised is "unknown",
 * never "managed".
 */
export type FileOwnershipState = "managed" | "external" | "unknown";
export interface FileOwnershipSeal {
  state: FileOwnershipState;
  checkedAt: string | null;
  sharedWith: string[];
}

const KNOWN_OWNERS = new Set(["torrent", "import-source", "recycle", "tombstone"]);

export function fileOwnershipSeal(value: unknown): FileOwnershipSeal {
  const unknown: FileOwnershipSeal = { state: "unknown", checkedAt: null, sharedWith: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) return unknown;
  const raw = value as Record<string, unknown>;
  const state = raw.state === "managed" || raw.state === "external" ? raw.state : null;
  if (!state) return unknown;
  const checkedAt =
    typeof raw.checkedAt === "string" && !Number.isNaN(Date.parse(raw.checkedAt)) ? raw.checkedAt : null;
  const sharedWith = Array.isArray(raw.sharedWith)
    ? [...new Set(raw.sharedWith.filter((o): o is string => typeof o === "string" && KNOWN_OWNERS.has(o)))]
    : [];
  return { state, checkedAt, sharedWith };
}
