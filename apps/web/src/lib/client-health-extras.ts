/** OP054: one download folder's free space as the server measured it. */
export interface DownloadFolderSpace {
  path: string;
  freeBytes: number | null;
  totalBytes: number | null;
  state: "ok" | "low" | "unknown";
}

/** FE078: imports of this client that stopped on an unmapped folder. */
export interface PathBlockedSummary {
  total: number;
  reachable: number;
}

export const EXPIRY_WARNING_DAYS = 14;

export type AccountExpiryView =
  | { state: "unknown" }
  | { state: "ok" | "soon"; daysLeft: number; expiresAt: string }
  | { state: "expired"; expiresAt: string };

/** Pure: whole days left on a reported subscription end; unknown when the client reports none. */
export function accountExpiryView(expiresAt: string | null | undefined, now: Date): AccountExpiryView {
  const at = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(at)) return { state: "unknown" };
  const left = at - now.getTime();
  if (left <= 0) return { state: "expired", expiresAt: expiresAt! };
  const daysLeft = Math.floor(left / 86_400_000);
  return { state: daysLeft < EXPIRY_WARNING_DAYS ? "soon" : "ok", daysLeft, expiresAt: expiresAt! };
}

/** Pure: the used share (0..1) of a folder's filesystem, or null when it is not known. */
export function usedShare(space: DownloadFolderSpace): number | null {
  if (space.freeBytes === null || space.totalBytes === null || !(space.totalBytes > 0)) return null;
  return Math.min(1, Math.max(0, (space.totalBytes - space.freeBytes) / space.totalBytes));
}

/** Pure: offer a retry only when at least one blocked import resolves again. */
export function canRetryBlockedImports(summary: PathBlockedSummary | null | undefined): boolean {
  return Boolean(summary && summary.reachable > 0);
}
