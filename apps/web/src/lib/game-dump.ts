/** OM092 — dump verification as `GET /games/:id/dump-check` returns it. */
export type DumpRowState =
  | "verified"
  | "mismatch"
  | "unknown"
  | "not-checked"
  | "packed"
  | "folder"
  | "missing"
  | "too-large"
  | "unreadable";

export interface DumpCheckRow {
  editionId: string;
  name: string | null;
  state: DumpRowState;
  checkedAt: string | null;
  datName: string | null;
  knownName: string | null;
}

export interface DumpCheckResponse {
  datCount: number;
  running: boolean;
  rows: DumpCheckRow[];
}

export interface GameDat {
  id: string;
  name: string;
  version: string | null;
  source: "no-intro" | "redump" | "other";
  romCount: number;
  importedAt: string;
}

export type DatImportResult =
  | { ok: true; dat: { id: string; name: string; romCount: number; replaced: boolean; source: GameDat["source"] } }
  | { ok: false; reason: string };

export const DUMP_TONE: Record<DumpRowState, "success" | "danger" | "neutral" | "warning"> = {
  verified: "success",
  mismatch: "danger",
  unknown: "warning",
  "not-checked": "neutral",
  packed: "neutral",
  folder: "neutral",
  missing: "warning",
  "too-large": "neutral",
  unreadable: "danger",
};

/** Whether "check files" has anything to hash (stale or never-hashed files). */
export function needsHashing(rows: readonly DumpCheckRow[]): boolean {
  return rows.some((row) => row.state === "not-checked" || row.state === "unreadable");
}

/** Counts per outcome for the summary line. */
export function dumpSummary(rows: readonly DumpCheckRow[]): { verified: number; mismatch: number; unknown: number; other: number } {
  const verified = rows.filter((row) => row.state === "verified").length;
  const mismatch = rows.filter((row) => row.state === "mismatch").length;
  const unknown = rows.filter((row) => row.state === "unknown").length;
  return { verified, mismatch, unknown, other: rows.length - verified - mismatch - unknown };
}

/** The import failure reasons the server can return, mapped to catalogue keys. */
export const DAT_IMPORT_REASONS = ["not-logiqx", "no-name", "no-roms", "too-large"] as const;
export function datImportReasonKey(reason: string): string {
  return (DAT_IMPORT_REASONS as readonly string[]).includes(reason) ? `gameDump.importReason.${reason}` : "gameDump.importReason.other";
}
