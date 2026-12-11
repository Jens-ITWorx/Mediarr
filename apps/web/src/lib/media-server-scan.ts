import { t } from "../i18n/messages.js";

/** ST079: the last scan Mediarr requested from a media server, as the server API reports it. */
export interface MediaServerScan {
  kind: "targeted" | "full";
  at: string;
  durationMs: number;
  target: string | null;
  ok: boolean;
}

export function formatScanDuration(ms: number): string {
  return ms < 1000 ? t("st079.ms", { ms: Math.round(ms) }) : t("st079.seconds", { s: (ms / 1000).toFixed(1) });
}

/** What the card says; a full refresh is a warning because it rescans every library. */
export function scanLine(
  scan: MediaServerScan | null | undefined,
  formatTime: (iso: string) => string
): { tone: "info" | "warning" | "danger"; text: string } | null {
  if (!scan) return null;
  const when = formatTime(scan.at);
  const took = formatScanDuration(scan.durationMs);
  if (!scan.ok) return { tone: "danger", text: t("st079.failed", { when, took }) };
  if (scan.kind === "full") return { tone: "warning", text: t("st079.full", { when, took }) };
  return {
    tone: "info",
    text: scan.target
      ? t("st079.targeted", { when, took, target: scan.target })
      : t("st079.targetedNoTarget", { when, took }),
  };
}
