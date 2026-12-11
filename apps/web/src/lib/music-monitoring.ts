export interface MusicArtistMonitoringView {
  stored: boolean;
  effective: boolean;
}

export interface MusicAlbumMonitoringView {
  stored: boolean;
  artist: boolean;
  effective: boolean;
  pausedByArtist: boolean;
}

export type MusicMonitoringAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "monitoring-unknown";
    };

export interface MusicMonitoringAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  monitoringKnown: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveMusicArtistMonitoring(
  monitored: unknown,
  monitoring: unknown
): MusicArtistMonitoringView | null {
  if (typeof monitored !== "boolean" || !isRecord(monitoring)) return null;
  if (typeof monitoring.artist !== "boolean" || typeof monitoring.effective !== "boolean") {
    return null;
  }
  if (monitoring.artist !== monitored || monitoring.effective !== monitoring.artist) return null;
  return { stored: monitoring.artist, effective: monitoring.effective };
}

export function resolveMusicAlbumMonitoring(
  monitored: unknown,
  monitoring: unknown,
  expectedArtistMonitored?: boolean | null
): MusicAlbumMonitoringView | null {
  if (expectedArtistMonitored === null) return null;
  if (typeof monitored !== "boolean" || !isRecord(monitoring)) return null;
  if (
    typeof monitoring.album !== "boolean" ||
    typeof monitoring.artist !== "boolean" ||
    typeof monitoring.effective !== "boolean"
  ) {
    return null;
  }
  if (
    monitoring.album !== monitored ||
    monitoring.effective !== (monitoring.album && monitoring.artist) ||
    (expectedArtistMonitored !== undefined && monitoring.artist !== expectedArtistMonitored)
  ) {
    return null;
  }
  return {
    stored: monitoring.album,
    artist: monitoring.artist,
    effective: monitoring.effective,
    pausedByArtist: monitoring.album && !monitoring.artist,
  };
}

export function createArtistMonitoringChange(
  current: MusicArtistMonitoringView | null,
  monitored: boolean
): { expectedMonitored: boolean; monitored: boolean } | null {
  if (!current || current.stored === monitored) return null;
  return { expectedMonitored: current.stored, monitored };
}

export function createAlbumMonitoringChange(
  current: MusicAlbumMonitoringView | null,
  expectedArtistId: string,
  monitored: boolean
): {
  expectedMonitored: boolean;
  expectedArtistId: string;
  expectedArtistMonitored: boolean;
  monitored: boolean;
} | null {
  if (!current || !expectedArtistId.trim() || current.stored === monitored) return null;
  return {
    expectedMonitored: current.stored,
    expectedArtistId,
    expectedArtistMonitored: current.artist,
    monitored,
  };
}

export function musicMonitoringAccess(input: MusicMonitoringAccessInput): MusicMonitoringAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  if (!input.monitoringKnown) return { allowed: false, reason: "monitoring-unknown" };
  return { allowed: true };
}
