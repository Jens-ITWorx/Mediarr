import { t } from "../i18n/messages.js";
import type { LibraryProfileImpact, LibraryProfileImpactSummary } from "@mediarr/contracts";
/**
 * Ledger #269 G4/G5/G7 client helpers: Sonarr monitor modes for reapply and season pass, and the
 * Movie/Series mass editor's batching and result summaries.
 */
export const REAPPLY_MODES = () => [
  ["all", t("manageEpisodes.allEpisodes")],
  ["future", t("residual.future_episodes_airing_today_or_later_b0863e")],
  ["missing", t("residual.missing_episodes_no_file_yet_475930")],
  ["existing", t("residual.existing_episodes_with_a_file_2f9bfe")],
  ["recent", t("residual.recent_episodes_aired_in_the_last_90_days_or_later_18dcff")],
  ["pilot", t("library.add.monitorMode.pilot")],
  ["firstSeason", t("library.add.monitorMode.firstSeason")],
  ["lastSeason", t("library.add.monitorMode.lastSeason")],
  ["none", t("policyExperience.none")],
  ["keep", t("residual.keep_regular_episodes_as_they_are_294d3e")],
] as const;
export type ReapplyMode = ReturnType<typeof REAPPLY_MODES>[number][0];

export const SPECIALS_OPTIONS = () => [
  ["keep", t("residual.leave_specials_as_they_are_aef3d3")],
  ["monitor", t("library.add.monitorSpecials")],
  ["unmonitor", t("residual.unmonitor_specials_cb7f34")],
] as const;
export type SpecialsChoice = ReturnType<typeof SPECIALS_OPTIONS>[number][0];

export const SEASON_PASS_LIMIT = 50;
export const MASS_EDIT_LIMIT = 100;

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface SeasonPassReviewItem {
  ok: boolean;
  seriesId: string;
  title?: string;
  code?: string;
  message?: string;
  toMonitor?: number;
  toUnmonitor?: number;
  unmonitoredWithFiles?: number;
  seasonChanges?: { season: number; monitored: boolean }[];
  revision?: string;
  reviewToken?: string;
}

export function summarizeSeasonPassReview(items: readonly SeasonPassReviewItem[]) {
  const ready = items.filter((i) => i.ok);
  const changing = ready.filter(
    (i) => (i.toMonitor ?? 0) + (i.toUnmonitor ?? 0) + (i.seasonChanges?.length ?? 0) > 0
  );
  return {
    series: ready.length,
    changing: changing.length,
    toMonitor: ready.reduce((n, i) => n + (i.toMonitor ?? 0), 0),
    toUnmonitor: ready.reduce((n, i) => n + (i.toUnmonitor ?? 0), 0),
    unmonitoredWithFiles: ready.reduce((n, i) => n + (i.unmonitoredWithFiles ?? 0), 0),
    failed: items.filter((i) => !i.ok),
    /** only series whose flags change are sent to apply */
    applyItems: changing.map((i) => ({
      seriesId: i.seriesId,
      expectedRevision: i.revision!,
      reviewToken: i.reviewToken!,
    })),
  };
}

export function describeSeasonPass(summary: ReturnType<typeof summarizeSeasonPassReview>): string {
  if (summary.changing === 0)
    return t("residual.nothing_changes_all_value0_series_already_match_this_9a6597", { value0: summary.series });
  return t("residual.value0_of_value1_series_change_value2_episode_s_moni_2a3dac", { value0: summary.changing, value1: summary.series, value2: summary.toMonitor, value3: summary.toUnmonitor, value4: summary.unmonitoredWithFiles
      ? t("residual.value0_of_them_have_files_which_stay_on_disk_70f4b5", { value0: summary.unmonitoredWithFiles })
      : "" });
}

export interface MassEditChange {
  representationProfile?: {
    representationProfileId: string | null;
    expectedRepresentationProfileUpdatedAt?: string;
  };
  tags?: { add: number[]; remove: number[] };
  seriesType?: "standard" | "daily" | "anime";
}

export interface MassEditItemResult {
  id: string;
  ok: boolean;
  /** the reviewed item state; the apply sends it back as a compare-and-set */
  revision?: string;
  code?: string;
  message?: string;
  representationProfile?: "changed" | "unchanged";
  tags?: "changed" | "unchanged";
  seriesType?: "changed" | "unchanged";
  impact?: LibraryProfileImpact;
}

/** Count selected titles once per flag; missing, upgrading and unknown may overlap in a series. */
export function summarizeProfileImpact(results: readonly MassEditItemResult[]): LibraryProfileImpactSummary {
  const evaluated = results.filter((row): row is MassEditItemResult & { impact: LibraryProfileImpact } => row.ok && row.impact !== undefined);
  return {
    evaluatedTitles: evaluated.length,
    blockedTitles: results.filter(row => !row.ok).length,
    unknownTitles: evaluated.filter(row => row.impact.before.unknown || row.impact.after.unknown).length,
    missingAfterTitles: evaluated.filter(row => row.impact.after.missing).length,
    upgradeAfterTitles: evaluated.filter(row => row.impact.after.upgrade).length,
    newlyMissingTitles: evaluated.filter(row => row.impact.after.missing && !row.impact.before.missing && !row.impact.before.unknown).length,
    newlyUpgradeTitles: evaluated.filter(row => row.impact.after.upgrade && !row.impact.before.upgrade && !row.impact.before.unknown).length,
  };
}

export function hasMassEditChange(change: MassEditChange): boolean {
  return Boolean(
    change.representationProfile ||
      (change.tags && change.tags.add.length + change.tags.remove.length > 0) ||
      change.seriesType
  );
}

export function massEditBody(
  kind: "movie" | "series",
  ids: string[],
  change: MassEditChange,
  dryRun: boolean,
  revisions: Readonly<Record<string, string>> = {}
) {
  return {
    kind,
    ids,
    dryRun,
    ...(dryRun ? {} : { expectedRevisions: Object.fromEntries(ids.map((id) => [id, revisions[id]])) }),
    ...(change.representationProfile ? { representationProfile: change.representationProfile } : {}),
    ...(change.tags && change.tags.add.length + change.tags.remove.length > 0
      ? { tags: change.tags }
      : {}),
    ...(kind === "series" && change.seriesType ? { seriesType: change.seriesType } : {}),
  };
}

export function summarizeMassEdit(results: readonly MassEditItemResult[], includeProfileImpact = false) {
  const ok = results.filter((r) => r.ok);
  const changed = ok.filter(
    (r) =>
      r.representationProfile === "changed" || r.tags === "changed" || r.seriesType === "changed"
  );
  return {
    succeeded: ok.length,
    profileImpact: includeProfileImpact || ok.some(row => row.impact !== undefined) ? summarizeProfileImpact(results) : undefined,
    /** only previewed items that would change are applied, each with its revision */
    revisions: Object.fromEntries(
      changed.filter((r) => r.revision).map((r) => [r.id, r.revision!])
    ) as Record<string, string>,
    changed: changed.length,
    unchanged: ok.length - changed.length,
    failed: results.filter((r) => !r.ok),
  };
}
