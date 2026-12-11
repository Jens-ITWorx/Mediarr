import type { VideoRecentUpgradesPage } from "@mediarr/contracts";

/**
 * FS074 — a calm notice for upgrades that were imported since the operator last looked:
 * "Dune is now 2160p Remux (was 1080p WEB-DL)". Only journal-recorded upgrades with both qualities
 * recorded count; the "last seen" moment is a per-browser convenience (no server state).
 */
export interface UpgradeNoticeItem {
  id: string;
  kind: "movie" | "series";
  parentId: string;
  title: string;
  year: number | null;
  episode: { seasonNumber: number; episodeNumber: number } | null;
  before: string;
  after: string;
  recordedAt: string;
}

export const UPGRADE_NOTICE_STORAGE_KEY = "mediarr.upgradeNotice.lastSeen";
export const UPGRADE_NOTICE_LIMIT = 5;
const DAY_MS = 86_400_000;

/** Upgrades newer than `lastSeen` (or the last day when never seen), newest first, bounded. */
export function freshUpgrades(
  pages: ReadonlyArray<VideoRecentUpgradesPage | undefined>,
  lastSeen: string | null,
  now: number
): UpgradeNoticeItem[] {
  const seen = lastSeen && Number.isFinite(Date.parse(lastSeen)) ? Date.parse(lastSeen) : now - DAY_MS;
  const items: UpgradeNoticeItem[] = [];
  for (const page of pages) {
    for (const item of page?.items ?? []) {
      const upgrade = item.latestUpgrade;
      if (upgrade.outcome !== "upgraded") continue;
      if (!upgrade.before.quality || !upgrade.after.quality) continue;
      if (Date.parse(upgrade.recordedAt) <= seen) continue;
      items.push({
        id: upgrade.id,
        kind: upgrade.kind,
        parentId: upgrade.parentId,
        title: item.card.title,
        year: item.card.year,
        episode: upgrade.episode
          ? { seasonNumber: upgrade.episode.seasonNumber, episodeNumber: upgrade.episode.episodeNumber }
          : null,
        before: upgrade.before.quality,
        after: upgrade.after.quality,
        recordedAt: upgrade.recordedAt,
      });
    }
  }
  items.sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt) || a.id.localeCompare(b.id));
  return items.slice(0, UPGRADE_NOTICE_LIMIT);
}

/** "Dune" or "Severance S01E03" — the subject of one notice line. */
export function upgradeNoticeSubject(item: UpgradeNoticeItem): string {
  if (!item.episode) return item.title;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${item.title} S${pad(item.episode.seasonNumber)}E${pad(item.episode.episodeNumber)}`;
}

/** The newest recorded moment among the shown items: what "dismiss" marks as seen. */
export function upgradeNoticeSeenMark(items: readonly UpgradeNoticeItem[]): string | null {
  return items.reduce<string | null>(
    (latest, item) => (latest === null || Date.parse(item.recordedAt) > Date.parse(latest) ? item.recordedAt : latest),
    null
  );
}
