import { t } from "../i18n/messages.js";

/** FE090: the answer of `/integrations/audiobookshelf/progress` and how the detail page words it. */
export interface AbsProgress {
  progress: number | null;
  currentTimeSeconds: number | null;
  durationSeconds: number | null;
  finished: boolean;
  lastUpdate: string | null;
}

export type AbsProgressAnswer =
  | { state: "found"; connection: string; progress: AbsProgress }
  | { state: "not-started"; connection: string }
  | { state: "not-published" }
  | { state: "no-connection" }
  | { state: "unreachable"; error: string | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function readAbsProgress(value: unknown): AbsProgressAnswer {
  if (!isRecord(value)) throw new Error(t("absProgress.invalid"));
  const connection = typeof value.connection === "string" ? value.connection : "";
  switch (value.state) {
    case "found": {
      const raw = value.progress;
      if (!isRecord(raw)) throw new Error(t("absProgress.invalid"));
      return {
        state: "found",
        connection,
        progress: {
          progress: num(raw.progress),
          currentTimeSeconds: num(raw.currentTimeSeconds),
          durationSeconds: num(raw.durationSeconds),
          finished: raw.finished === true,
          lastUpdate: typeof raw.lastUpdate === "string" ? raw.lastUpdate : null,
        },
      };
    }
    case "not-started":
      return { state: "not-started", connection };
    case "not-published":
      return { state: "not-published" };
    case "no-connection":
      return { state: "no-connection" };
    case "unreachable":
      return { state: "unreachable", error: typeof value.error === "string" ? value.error : null };
    default:
      throw new Error(t("absProgress.invalid"));
  }
}

/** "1:05:12" style clock for a listening position. */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/** The one-line position summary: percentage, position of duration and time left when known. */
export function absPositionLine(progress: AbsProgress): string {
  if (progress.finished) return t("absProgress.finished");
  const percent = progress.progress === null ? null : Math.round(progress.progress * 100);
  if (progress.currentTimeSeconds !== null && progress.durationSeconds !== null && progress.durationSeconds > 0)
    return t("absProgress.position", {
      percent: percent ?? Math.round((progress.currentTimeSeconds / progress.durationSeconds) * 100),
      at: formatClock(progress.currentTimeSeconds),
      total: formatClock(progress.durationSeconds),
      left: formatClock(progress.durationSeconds - progress.currentTimeSeconds),
    });
  if (percent !== null) return t("absProgress.percentOnly", { percent });
  return t("absProgress.unknownPosition");
}
