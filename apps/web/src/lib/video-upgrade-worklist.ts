import { videoUpgradeCandidatesPageSchema, type VideoUpgradeCandidatesPage } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { qualityLabel } from "./quality-label.js";

export const VIDEO_UPGRADE_MAX_PAGES = 20;
export function readVideoUpgradePage(value: unknown, kind: "movie" | "series", q: string, cursor: string | null): VideoUpgradeCandidatesPage {
  const parsed = videoUpgradeCandidatesPageSchema.safeParse(value);
  if (!parsed.success || parsed.data.kind !== kind || parsed.data.q !== q || parsed.data.cursor !== cursor ||
    (parsed.data.nextCursor !== null && (parsed.data.nextCursor === cursor || parsed.data.scanned === 0)) ||
    parsed.data.items.some(item => (item.episode !== null && (item.episode.seasonNumber < 0 || item.episode.episodeNumber < 0)) || new Set(item.evidence.map(evidence => evidence.slot)).size !== item.evidence.length ||
      item.evidence.some(evidence => evidence.reason === "format_score" &&
        (evidence.currentScore === null || evidence.targetScore === null || evidence.currentScore >= evidence.targetScore))))
    throw new Error(t("videoUpgrade.invalidEvidence"));
  return parsed.data;
}

export function assertVideoUpgradeContinuation(page: VideoUpgradeCandidatesPage, prior: readonly VideoUpgradeCandidatesPage[]): void {
  const index = prior.findIndex(previous => previous.cursor === page.cursor);
  const earlier = index < 0 ? prior : prior.slice(0, index);
  if ((index < 0 && prior.length > 0 && prior[prior.length - 1]!.nextCursor !== page.cursor) ||
    (page.nextCursor !== null && earlier.some(previous => previous.cursor === page.nextCursor || previous.nextCursor === page.nextCursor)))
    throw new Error(t("videoUpgrade.invalidEvidence"));
}
/** TanStack passes the in-progress fresh page chain here, including during sequential refetch. */
export function videoUpgradeNextCursor(page: VideoUpgradeCandidatesPage, pages: readonly VideoUpgradeCandidatesPage[]): string | undefined {
  assertVideoUpgradeContinuation(page, pages.slice(0, -1));
  return page.nextCursor ?? undefined;
}

/** First evidence wins across cursor boundaries; loaded positives never become a global total. */
export function videoUpgradeWindow(pages: readonly VideoUpgradeCandidatesPage[]) {
  const seen = new Set<string>();
  return {
    items: pages.flatMap(page => page.items).filter(item => { if (seen.has(item.card.id)) return false; seen.add(item.card.id); return true; }),
    scanned: pages.reduce((count, page) => count + page.scanned, 0),
    unknown: pages.reduce((count, page) => count + page.unknownEvidenceCount, 0),
    complete: pages.length > 0 && pages[pages.length - 1]!.complete,
    windowed: pages.length > 0 && pages[0]!.cursor !== null,
  };
}
export function videoUpgradeQuality(evidence: VideoUpgradeCandidatesPage["items"][number]["evidence"][number]): string {
  const current = qualityLabel(evidence.currentQuality) ?? evidence.currentQuality;
  const target = qualityLabel(evidence.targetQuality) ?? evidence.targetQuality;
  return evidence.reason === "format_score"
    ? t("videoUpgrade.score", { currentQuality: current, targetQuality: target, current: evidence.currentScore!, target: evidence.targetScore! })
    : t("videoUpgrade.quality", { current, target });
}
