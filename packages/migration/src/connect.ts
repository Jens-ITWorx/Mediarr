/**
 * Donor "Connect" entries (Radarr/Sonarr/Lidarr `/notification`). Mediarr does not import them:
 * a media-server library update is replaced by Mediarr's own integrations, and webhooks keep their
 * donor payload format. The switchover checklist only needs to know what the donor still does on
 * import, so this summary keeps the kind, the host and the import trigger and never a token, path,
 * query or other setting.
 */
export type ArrConnectKind = "plex" | "emby" | "webhook" | "other";

export interface ArrConnectEntry {
  name: string;
  implementation: string;
  kind: ArrConnectKind;
  /** host[:port] only; null when the donor did not report one */
  host: string | null;
  /** fires when the donor imports or upgrades a file (and, for a media server, updates its library) */
  onImport: boolean;
}

export const ARR_CONNECTION_LIMIT = 64;

const KINDS: Record<string, ArrConnectKind> = {
  PlexServer: "plex",
  // Sonarr/Radarr's Emby connection is "MediaBrowser"; Jellyfin users configure the same one.
  MediaBrowser: "emby",
  Webhook: "webhook",
};

function fieldValues(row: Record<string, unknown>): Map<string, unknown> {
  const fields = Array.isArray(row.fields) ? row.fields : [];
  return new Map(fields.flatMap((field: unknown) =>
    field && typeof field === "object" && typeof (field as { name?: unknown }).name === "string"
      ? [[(field as { name: string }).name, (field as { value?: unknown }).value] as const] : []));
}

function hostOf(fields: Map<string, unknown>): string | null {
  const url = fields.get("url");
  if (typeof url === "string" && url) {
    try {
      return new URL(url).host || null;
    } catch {
      return null;
    }
  }
  const host = fields.get("host");
  if (typeof host !== "string" || !/^[A-Za-z0-9.:[\]-]{1,253}$/.test(host)) return null;
  const port = fields.get("port");
  return Number.isSafeInteger(port) && (port as number) > 0 && (port as number) < 65536 ? `${host}:${String(port)}` : host;
}

/** Bounded, secret-free summary of the donor's Connect entries, ordered by name. */
export function summarizeArrConnections(rows: readonly Record<string, unknown>[]): ArrConnectEntry[] {
  return rows.slice(0, ARR_CONNECTION_LIMIT).flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const implementation = typeof row.implementation === "string" ? row.implementation.slice(0, 60) : "";
    if (!implementation) return [];
    const fields = fieldValues(row);
    const kind = KINDS[implementation] ?? "other";
    const triggered = row.onDownload === true || row.onUpgrade === true || row.onImportComplete === true ||
      row.onReleaseImport === true;
    const updatesLibrary = kind === "plex" || kind === "emby" ? fields.get("updateLibrary") !== false : true;
    return [{
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 120) : implementation,
      implementation,
      kind,
      host: hostOf(fields),
      onImport: triggered && updatesLibrary,
    }];
  }).sort((a, b) => a.name.localeCompare(b.name) || a.implementation.localeCompare(b.implementation));
}

/**
 * The donor's "minimum free space when importing" in bytes (Radarr/Sonarr store whole megabytes of
 * 1024 * 1024 bytes); null when the donor did not report a usable value.
 */
export function arrImportMinFreeBytes(mediaManagement: Record<string, unknown> | null | undefined): number | null {
  const mb = mediaManagement?.minimumFreeSpaceWhenImporting;
  if (typeof mb !== "number" || !Number.isSafeInteger(mb) || mb < 0 || mb > 10 * 1024 * 1024) return null;
  return mb * 1024 * 1024;
}

const REVISION_VALUES = ["preferAndUpgrade", "doNotUpgrade", "doNotPrefer"] as const;
/** The donor's "Propers and Repacks" setting; null when absent or unknown. */
export function arrRevisionPreference(mediaManagement: Record<string, unknown> | null | undefined):
  (typeof REVISION_VALUES)[number] | null {
  const raw = mediaManagement?.downloadPropersAndRepacks;
  if (typeof raw !== "string") return null;
  return REVISION_VALUES.find((value) => value.toLowerCase() === raw.toLowerCase()) ?? null;
}
