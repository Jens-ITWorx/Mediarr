import { t } from "../i18n/messages.js";

/** FE111: the answer of `/subtitles/sync/check` and how the workbench words it. */
export type SyncCheck =
  | { state: "not-external" }
  | { state: "no-transcript"; language: string }
  | { state: "unreadable" }
  | { state: "checked"; verdict: "in-sync" | "offset" | "unclear"; offsetMs: number | null; pairs: number; agreement: number; transcriptCreatedAt: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function readSyncCheck(value: unknown): SyncCheck {
  if (!isRecord(value)) throw new Error(t("subtitleSyncCheck.invalid"));
  if (value.state === "not-external") return { state: "not-external" };
  if (value.state === "unreadable") return { state: "unreadable" };
  if (value.state === "no-transcript") return { state: "no-transcript", language: typeof value.language === "string" ? value.language : "" };
  if (value.state === "checked" && (value.verdict === "in-sync" || value.verdict === "offset" || value.verdict === "unclear"))
    return {
      state: "checked",
      verdict: value.verdict,
      offsetMs: typeof value.offsetMs === "number" && Number.isFinite(value.offsetMs) ? value.offsetMs : null,
      pairs: typeof value.pairs === "number" ? value.pairs : 0,
      agreement: typeof value.agreement === "number" ? value.agreement : 0,
      transcriptCreatedAt: typeof value.transcriptCreatedAt === "string" ? value.transcriptCreatedAt : "",
    };
  throw new Error(t("subtitleSyncCheck.invalid"));
}

/** The sentence for a check result. */
export function syncCheckMessage(check: SyncCheck): string {
  switch (check.state) {
    case "not-external":
      return t("subtitleSyncCheck.notExternal");
    case "unreadable":
      return t("subtitleSyncCheck.unreadable");
    case "no-transcript":
      return t("subtitleSyncCheck.noTranscript", { language: check.language });
    case "checked":
      if (check.verdict === "unclear") return t("subtitleSyncCheck.unclear", { pairs: check.pairs });
      if (check.verdict === "in-sync") return t("subtitleSyncCheck.inSync", { pairs: check.pairs });
      return (check.offsetMs ?? 0) < 0
        ? t("subtitleSyncCheck.late", { seconds: (Math.abs(check.offsetMs ?? 0) / 1000).toFixed(2), pairs: check.pairs })
        : t("subtitleSyncCheck.early", { seconds: ((check.offsetMs ?? 0) / 1000).toFixed(2), pairs: check.pairs });
  }
}

/** An offset worth putting in the timing field: a clear, non-zero fixed shift. */
export const usableOffset = (check: SyncCheck | null | undefined): number | null =>
  check?.state === "checked" && check.verdict === "offset" && check.offsetMs !== null && check.offsetMs !== 0 ? check.offsetMs : null;
