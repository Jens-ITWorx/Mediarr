import { t } from "../i18n/messages.js";

/** FE010 — the server's remote-stream rule and what the last check saw (GET /download-clients/remote-stream-throttle). */
export interface RemoteStreamSettings {
  version: 1;
  enabled: boolean;
  downloadKiBps: number | null;
  uploadKiBps: number | null;
}
export type RemoteStreamReason =
  | "disabled"
  | "no-media-server"
  | "remote-stream"
  | "no-remote-stream"
  | "location-unknown"
  | "check-failed";
export interface RemoteStreamState {
  checkedAt: string;
  active: boolean;
  reason: RemoteStreamReason;
  remoteSessions: number;
  lanSessions: number;
  unknownSessions: number;
  serversChecked: number;
  serversFailed: number;
  externalChanges: "allowed" | "suppressed";
  applied: { active: boolean; at: string } | null;
}
export interface RemoteStreamResponse {
  settings: RemoteStreamSettings;
  state: RemoteStreamState | null;
  supportedClients: number;
  mediaServers: number;
}

export type RemoteStreamTone = "neutral" | "info" | "warning" | "success";

/**
 * One honest line about the rule now: whether it is lowering downloads, why or why not, and
 * whether the runtime mode withholds the change. Never claims a limit was applied unless the
 * last bandwidth pass recorded it.
 */
export function describeRemoteStream(data: RemoteStreamResponse): { tone: RemoteStreamTone; text: string } {
  const { settings, state } = data;
  if (!settings.enabled) return { tone: "neutral", text: t("remoteStream.status.off") };
  if (data.mediaServers === 0) return { tone: "warning", text: t("remoteStream.status.noServer") };
  if (data.supportedClients === 0) return { tone: "warning", text: t("remoteStream.status.noClient") };
  if (!state) return { tone: "neutral", text: t("remoteStream.status.notChecked") };
  if (state.active) {
    if (state.externalChanges === "suppressed")
      return { tone: "warning", text: t("remoteStream.status.suppressed", { count: state.remoteSessions }) };
    return state.applied?.active
      ? { tone: "success", text: t("remoteStream.status.lowered", { count: state.remoteSessions }) }
      : { tone: "info", text: t("remoteStream.status.pending", { count: state.remoteSessions }) };
  }
  if (state.applied?.active) return { tone: "info", text: t("remoteStream.status.restoring") };
  switch (state.reason) {
    case "check-failed":
      return { tone: "warning", text: t("remoteStream.status.checkFailed") };
    case "location-unknown":
      return { tone: "neutral", text: t("remoteStream.status.locationUnknown", { count: state.unknownSessions }) };
    default:
      return { tone: "neutral", text: t("remoteStream.status.idle") };
  }
}

/** Empty means no limit; otherwise a whole number of KiB/s within the client's range. */
export function parseRemoteLimit(text: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const value = Number(trimmed);
  return value >= 1 && value <= 2_097_151 ? { ok: true, value } : { ok: false };
}

/** The settings to save from the form, or null when the form cannot be saved as is. */
export function remoteStreamDraft(enabled: boolean, download: string, upload: string): RemoteStreamSettings | null {
  const down = parseRemoteLimit(download);
  const up = parseRemoteLimit(upload);
  if (!down.ok || !up.ok) return null;
  if (enabled && down.value === null && up.value === null) return null;
  return { version: 1, enabled, downloadKiBps: down.value, uploadKiBps: up.value };
}

export function matchesRemoteStreamReceipt(
  value: unknown,
  submitted: RemoteStreamSettings
): value is { settings: RemoteStreamSettings } {
  if (!value || typeof value !== "object" || !("settings" in value)) return false;
  const settings = (value as { settings: unknown }).settings as Record<string, unknown> | null;
  return (
    !!settings &&
    settings.version === 1 &&
    settings.enabled === submitted.enabled &&
    settings.downloadKiBps === submitted.downloadKiBps &&
    settings.uploadKiBps === submitted.uploadKiBps
  );
}
