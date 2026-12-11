import { videoUpgradeHistoryPageSchema, videoRecentUpgradesPageSchema, type VideoUpgradeHistoryEntry, type VideoUpgradeHistoryPage, type VideoRecentUpgradesPage } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { qualityLabel } from "./quality-label.js";
export const VIDEO_HISTORY_MAX_PAGES = 20;
export type VideoHistoryKind = "movie" | "series";
const invalid = (): never => { throw new Error(t("recordedUpgrade.invalid")); };
const before = (left: VideoUpgradeHistoryEntry, right: VideoUpgradeHistoryEntry) => Date.parse(left.recordedAt) < Date.parse(right.recordedAt) || (Date.parse(left.recordedAt) === Date.parse(right.recordedAt) && left.id < right.id);
export function readVideoUpgradeHistory(value: unknown, kind: VideoHistoryKind, id: string, cursor: string | null): VideoUpgradeHistoryPage {
  const parsed = videoUpgradeHistoryPageSchema.safeParse(value);
  if (!parsed.success || parsed.data.kind !== kind || parsed.data.id !== id || parsed.data.cursor !== cursor || (parsed.data.nextCursor !== null && (!parsed.data.nextCursor.trim() || parsed.data.nextCursor === cursor)) || parsed.data.entries.some((entry, index) => index > 0 && !before(entry, parsed.data.entries[index - 1]!))) return invalid();
  return parsed.data;
}
const recentBefore = (left: VideoRecentUpgradesPage["items"][number], right: VideoRecentUpgradesPage["items"][number]) => Date.parse(left.latestUpgrade.recordedAt) < Date.parse(right.latestUpgrade.recordedAt) || (Date.parse(left.latestUpgrade.recordedAt) === Date.parse(right.latestUpgrade.recordedAt) && left.card.id < right.card.id);
export function readVideoRecentUpgrades(value: unknown, kind: VideoHistoryKind, q: string, cursor: string | null): VideoRecentUpgradesPage {
  const parsed = videoRecentUpgradesPageSchema.safeParse(value);
  if (!parsed.success || parsed.data.kind !== kind || parsed.data.q !== q || parsed.data.cursor !== cursor || (parsed.data.nextCursor !== null && (!parsed.data.nextCursor.trim() || parsed.data.nextCursor === cursor)) || parsed.data.items.some((item, index) => index > 0 && !recentBefore(item, parsed.data.items[index - 1]!))) return invalid();
  return parsed.data;
}
function chain(page: { cursor: string | null; nextCursor: string | null }, prior: readonly { cursor: string | null; nextCursor: string | null }[]) {
  if (prior.length > 0 && prior[prior.length - 1]!.nextCursor !== page.cursor || page.nextCursor !== null && prior.some(old => old.cursor === page.nextCursor || old.nextCursor === page.nextCursor)) invalid();
}
export function videoHistoryNextCursor(page: VideoUpgradeHistoryPage, pages: readonly VideoUpgradeHistoryPage[]): string | undefined {
  const prior = pages.slice(0, -1); chain(page, prior);
  const earlier = prior.flatMap(value => value.entries), ids = new Set(earlier.map(entry => entry.id));
  if (page.entries.some(entry => ids.has(entry.id)) || earlier.length > 0 && page.entries.length > 0 && !before(page.entries[0]!, earlier[earlier.length - 1]!)) invalid();
  return page.nextCursor ?? undefined;
}
export function videoRecentUpgradesNextCursor(page: VideoRecentUpgradesPage, pages: readonly VideoRecentUpgradesPage[]): string | undefined {
  const prior = pages.slice(0, -1); chain(page, prior);
  const earlier = prior.flatMap(value => value.items), ids = new Set(earlier.map(item => item.card.id));
  if (prior.some(old => old.kind !== page.kind || old.q !== page.q || old.window.since !== page.window.since || old.window.asOf !== page.window.asOf) || page.items.some(item => ids.has(item.card.id)) || earlier.length > 0 && page.items.length > 0 && !recentBefore(page.items[0]!, earlier[earlier.length - 1]!)) invalid();
  return page.nextCursor ?? undefined;
}
export function recordedUpgradeQuality(value: string | null): string { return qualityLabel(value) ?? value ?? t("recordedUpgrade.unknown"); }
export function recordedUpgradeScore(value: number | null): string { return value === null ? t("recordedUpgrade.unknown") : String(value); }
