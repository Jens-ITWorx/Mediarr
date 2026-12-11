import { t, type MessageKey } from "../i18n/messages.js";

/** FE064: the answer of `/insights/upscale-suspects`. */
export type UpscaleSignal = "low-bitrate" | "very-low-bitrate" | "8-bit-sdr";

export interface UpscaleSuspect {
  fileId: string;
  title: string | null;
  owner: { kind: "movie" | "series"; id: string } | null;
  verdict: "likely" | "possible";
  signals: UpscaleSignal[];
  bitrate: number | null;
  codec: string | null;
  sizeBytes: number;
}

export interface UpscaleSuspects {
  scanned: number;
  uhdFiles: number;
  unknown: number;
  suspects: UpscaleSuspect[];
}

const SIGNALS: readonly UpscaleSignal[] = ["low-bitrate", "very-low-bitrate", "8-bit-sdr"];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function readUpscaleSuspects(value: unknown): UpscaleSuspects {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.suspects)) throw new Error(t("upscaleSuspects.invalid"));
  return {
    scanned: num(value.scanned) ?? 0,
    uhdFiles: num(value.uhdFiles) ?? 0,
    unknown: num(value.unknown) ?? 0,
    suspects: value.suspects.filter(isRecord).flatMap((row): UpscaleSuspect[] => {
      if (typeof row.fileId !== "string" || (row.verdict !== "likely" && row.verdict !== "possible")) return [];
      const owner: UpscaleSuspect["owner"] =
        isRecord(row.owner) && (row.owner.kind === "movie" || row.owner.kind === "series") && typeof row.owner.id === "string"
          ? { kind: row.owner.kind, id: row.owner.id }
          : null;
      return [{
        fileId: row.fileId,
        title: typeof row.title === "string" ? row.title : null,
        owner,
        verdict: row.verdict,
        signals: Array.isArray(row.signals) ? row.signals.filter((s): s is UpscaleSignal => SIGNALS.includes(s as UpscaleSignal)) : [],
        bitrate: num(row.bitrate),
        codec: typeof row.codec === "string" ? row.codec : null,
        sizeBytes: num(row.sizeBytes) ?? 0,
      }];
    }),
  };
}

export const upscaleSignalLabel = (signal: UpscaleSignal): MessageKey => `upscaleSuspects.signal.${signal}` as MessageKey;

/** "8.0 Mbit/s" or the honest unknown. */
export const formatBitrate = (bitrate: number | null): string =>
  bitrate === null ? t("upscaleSuspects.bitrateUnknown") : t("upscaleSuspects.bitrate", { value: (bitrate / 1_000_000).toFixed(1) });
