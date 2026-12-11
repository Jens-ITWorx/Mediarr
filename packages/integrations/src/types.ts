/** Shared integration contracts (M13). */

export interface IntegrationHealth {
  ok: boolean;
  version?: string;
  detail?: string;
  checkedAt: string;
}

export interface MediaLibraryInfo {
  id: string;
  name: string;
  kind: string | null;
  paths: string[];
}

/** Ok even when the remote answered with an auth error — reachability and auth are reported
 * separately so the Integration Center can say WHICH half is broken. */
export function healthFrom(ok: boolean, detail?: string, version?: string): IntegrationHealth {
  return {
    ok,
    ...(version !== undefined ? { version } : {}),
    ...(detail !== undefined ? { detail } : {}),
    checkedAt: new Date().toISOString(),
  };
}

export interface MediaServerPublishResult {
  published: boolean;
  /** what was refreshed or scanned (a section, a library id, the path), when known */
  target: string | null;
  note?: string;
}

/**
 * The shared MediaServerPublisher contract (master TODO 204): Plex/Jellyfin/Emby and Audiobookshelf
 * make one Mediarr path visible with a targeted refresh/scan. A publisher never rescans a whole
 * server implicitly; broad refresh stays an explicit, separate command.
 */
export interface MediaServerPublisher {
  readonly kind: string;
  test(): Promise<IntegrationHealth>;
  libraries(): Promise<MediaLibraryInfo[]>;
  publishPath(path: string): Promise<MediaServerPublishResult>;
}

export function isMediaServerPublisher(value: unknown): value is MediaServerPublisher {
  const candidate = value as Partial<MediaServerPublisher> | null;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof candidate.publishPath === "function" &&
    typeof candidate.test === "function" &&
    typeof candidate.libraries === "function"
  );
}
