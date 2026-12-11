import { t } from "../i18n/messages.js";

/** FE104: the answer of `/integrations/tdarr/savings`. */
export interface TdarrSavingRow {
  derivationId: string;
  movieId: string;
  title: string | null;
  slot: string;
  sourceBytes: number;
  outputBytes: number;
  savedBytes: number;
  importedAt: string;
}

export interface TdarrSavings {
  imported: number;
  unknownSize: number;
  totalSourceBytes: number;
  totalOutputBytes: number;
  totalSavedBytes: number;
  items: TdarrSavingRow[];
  tdarr: { connection: string; savedGb: number | null; transcodes: number | null; error: string | null }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function readTdarrSavings(value: unknown): TdarrSavings {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items) || !Array.isArray(value.tdarr))
    throw new Error(t("tdarrSavings.invalid"));
  return {
    imported: num(value.imported) ?? 0,
    unknownSize: num(value.unknownSize) ?? 0,
    totalSourceBytes: num(value.totalSourceBytes) ?? 0,
    totalOutputBytes: num(value.totalOutputBytes) ?? 0,
    totalSavedBytes: num(value.totalSavedBytes) ?? 0,
    items: value.items.filter(isRecord).flatMap((row) =>
      typeof row.derivationId === "string" && typeof row.movieId === "string" && num(row.sourceBytes) !== null && num(row.outputBytes) !== null
        ? [{
            derivationId: row.derivationId,
            movieId: row.movieId,
            title: typeof row.title === "string" ? row.title : null,
            slot: typeof row.slot === "string" ? row.slot : "",
            sourceBytes: num(row.sourceBytes)!,
            outputBytes: num(row.outputBytes)!,
            savedBytes: num(row.savedBytes) ?? num(row.sourceBytes)! - num(row.outputBytes)!,
            importedAt: typeof row.importedAt === "string" ? row.importedAt : "",
          }]
        : []
    ),
    tdarr: value.tdarr.filter(isRecord).map((row) => ({
      connection: typeof row.connection === "string" ? row.connection : "",
      savedGb: num(row.savedGb),
      transcodes: num(row.transcodes),
      error: typeof row.error === "string" ? row.error : null,
    })),
  };
}

/** Percentage of the source size the Tdarr version saves (negative = it grew); null without a source. */
export function savedPercent(sourceBytes: number, outputBytes: number): number | null {
  if (sourceBytes <= 0) return null;
  return Math.round(((sourceBytes - outputBytes) / sourceBytes) * 100);
}
