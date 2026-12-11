import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import {
  MASS_EDIT_LIMIT,
  REAPPLY_MODES,
  SEASON_PASS_LIMIT,
  SPECIALS_OPTIONS,
  chunk,
  describeSeasonPass,
  hasMassEditChange,
  massEditBody,
  summarizeMassEdit,
  summarizeSeasonPassReview,
  type MassEditChange,
  type MassEditItemResult,
  type ReapplyMode,
  type SeasonPassReviewItem,
  type SpecialsChoice,
} from "../lib/library-mass-edit.js";
import { Button, SelectInput } from "./ui/index.js";
import type { useBulkSelection } from "./BulkSelection.js";
import { t } from "../i18n/messages.js";
import { mixedReadScope, useSession } from "../auth.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { requireMassEditEvidence, requireSeasonPassApplyEvidence, requireSeasonPassReviewEvidence } from "../lib/library-batch-evidence.js";

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : t("seriesMonitoringReapply.theChangeFailed");

/**
 * Radarr Movie Editor / Sonarr Series Editor (ledger #269 G7) and Sonarr Season Pass (G5) for the
 * current bulk selection. Every change is previewed first; results are reported per item.
 */
interface LibraryMassEditProps {
  kind: "movie" | "series";
  selection: ReturnType<typeof useBulkSelection>;
  onDone: () => void;
}

export function LibraryMassEdit(props: LibraryMassEditProps) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin" || !props.selection.active) return null;
  // A different selection/account cannot inherit an old preview or continue its remaining batches.
  const key = JSON.stringify([...scope, props.kind, [...props.selection.selected].sort()]);
  return <LibraryMassEditContent key={key} {...props} scope={scope} />;
}

function LibraryMassEditContent({ kind, selection, onDone, scope }: LibraryMassEditProps & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const alive = useRef(true);
  const locked = useRef(false);
  const stopped = useRef(false);
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const currentAdmin = () => isCurrentLibraryAdmin(qc, scope);
  const assertCurrent = (mutation: boolean, completed = false) => {
    if (!alive.current || (!completed && stopped.current)) throw new Error(t("libraryMassEdit.reviewRequired"));
    requireLibraryBatchAuthority(qc, scope, mutation);
  };
  const begin = (total: number) => {
    if (locked.current || !selection.beginOperation()) throw new Error(t("libraryMassEdit.reviewRequired"));
    locked.current = true;
    stopped.current = false;
    setNotice(null);
    setProgress({ completed: 0, total });
  };
  const advance = (completed: number, total: number) => {
    if (alive.current && currentAdmin()) setProgress({ completed, total });
  };
  const ids = [...selection.selected];
  const catalog = useQuery({
    queryKey: ["library-edit-tags", ...scope],
    staleTime: 30_000,
    retry: false,
    enabled: selection.active,
    queryFn: ({ signal }) => api<{ catalog: { id: number; label: string }[] }>("/library/tag-catalog", { signal }),
  });
  const profiles = useQuery({
    queryKey: ["library-edit-profiles", kind, ...scope],
    staleTime: 30_000,
    retry: false,
    enabled: selection.active,
    queryFn: ({ signal }) =>
      api<{ profiles: { id: string; name: string; updatedAt: string }[] }>(
        `/representation-profiles?domain=${kind}`, { signal }
      ),
  });
  const [tagId, setTagId] = useState("");
  const [tagAction, setTagAction] = useState<"none" | "add" | "remove">("none");
  const [profile, setProfile] = useState("unchanged");
  const [seriesType, setSeriesType] = useState("unchanged");
  const [storedPreview, setPreview] = useState<(ReturnType<typeof summarizeMassEdit> & { change: MassEditChange; changeKey: string }) | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const change: MassEditChange = {
    ...(tagAction !== "none" && tagId
      ? { tags: { add: tagAction === "add" ? [Number(tagId)] : [], remove: tagAction === "remove" ? [Number(tagId)] : [] } }
      : {}),
    ...(profile === "inherit"
      ? { representationProfile: { representationProfileId: null } }
      : profile !== "unchanged"
        ? {
            representationProfile: {
              representationProfileId: profile,
              expectedRepresentationProfileUpdatedAt:
                profiles.data?.profiles.find((p) => p.id === profile)?.updatedAt ?? "",
            },
          }
        : {}),
    ...(kind === "series" && seriesType !== "unchanged"
      ? { seriesType: seriesType as "standard" | "daily" | "anime" }
      : {}),
  };
  const changeKey = JSON.stringify(change);
  const preview = storedPreview?.changeKey === changeKey ? storedPreview : null;
  const catalogReady = tagAction === "none" || (catalog.isSuccess && catalog.data.catalog.some(tag => String(tag.id) === tagId));
  const profileReady = profile === "unchanged" || (profiles.isSuccess &&
    (profile === "inherit" || profiles.data.profiles.some(item => item.id === profile)));
  const ready = ids.length > 0 && hasMassEditChange(change) && catalogReady && profileReady;

  const run = useMutation({
    mutationFn: async (dryRun: boolean) => {
      if (!ready || (!dryRun && !preview)) throw new Error(t("libraryMassEdit.reviewRequired"));
      const reviewedChange = dryRun ? structuredClone(change) : preview!.change;
      const reviewedKey = JSON.stringify(reviewedChange);
      const results: MassEditItemResult[] = [];
      const revisions = preview?.revisions ?? {};
      const targets = dryRun ? ids : Object.keys(revisions);
      begin(targets.length);
      try {
        for (const batch of chunk(targets, MASS_EDIT_LIMIT)) {
          assertCurrent(!dryRun);
          const response = await api<unknown>("/library/mass-edit", {
            method: "POST",
            body: JSON.stringify(massEditBody(kind, batch, reviewedChange, dryRun, revisions)),
          });
          results.push(...requireMassEditEvidence(response, batch, kind, dryRun, reviewedChange));
          advance(results.length, targets.length);
        }
        assertCurrent(false, true);
        return { dryRun, summary: summarizeMassEdit(results, reviewedChange.representationProfile !== undefined), change: reviewedChange, changeKey: reviewedKey };
      } finally { locked.current = false; selection.finishOperation(); }
    },
    onSuccess: ({ dryRun, summary, change: reviewedChange, changeKey: reviewedKey }) => {
      if (!alive.current || !currentAdmin()) return;
      if (dryRun) {
        setPreview({ ...summary, change: reviewedChange, changeKey: reviewedKey });
        return;
      }
      setPreview(null);
      setNotice(
        t("residual.updated_value0_item_s_value1_already_matched_value2__7a78a0", { value0: summary.changed, value1: summary.unchanged, value2: summary.failed.length })
      );
    },
    onError: (error, dryRun) => {
      if (!alive.current || !currentAdmin()) return;
      setPreview(null);
      setNotice(dryRun ? errorText(error) : t("libraryMassEdit.uncertainOutcome", { reason: errorText(error) }));
    },
    onSettled: (_data, _error, dryRun) => { if (!dryRun && currentAdmin()) onDone(); },
  });

  // -- season pass (series only) -------------------------------------------------------------
  const [mode, setMode] = useState<ReapplyMode>("keep");
  const [specials, setSpecials] = useState<SpecialsChoice>("keep");
  const [storedReview, setReview] = useState<{
    mode: ReapplyMode;
    specials: SpecialsChoice;
    summary: ReturnType<typeof summarizeSeasonPassReview>;
  } | null>(null);
  const review = storedReview?.mode === mode && storedReview.specials === specials ? storedReview : null;
  const reviewPass = useMutation({
    mutationFn: async () => {
      const items: SeasonPassReviewItem[] = [];
      begin(ids.length);
      try {
        for (const batch of chunk(ids, SEASON_PASS_LIMIT)) {
          assertCurrent(false);
          const response = await api<unknown>("/series/season-pass/review", {
            method: "POST", body: JSON.stringify({ seriesIds: batch, mode, specials }),
          });
          items.push(...requireSeasonPassReviewEvidence(response, batch, mode, specials));
          advance(items.length, ids.length);
        }
        assertCurrent(false, true);
        return { mode, specials, summary: summarizeSeasonPassReview(items) };
      } finally { locked.current = false; selection.finishOperation(); }
    },
    onSuccess: (value) => { if (alive.current && currentAdmin()) setReview(value); },
    onError: (error) => {
      if (!alive.current || !currentAdmin()) return;
      setReview(null); setNotice(errorText(error));
    },
  });
  const applyPass = useMutation({
    mutationFn: async (reviewed: NonNullable<typeof review>) => {
      if (reviewed !== review) throw new Error(t("libraryMassEdit.reviewRequired"));
      let applied = 0;
      let completed = 0;
      const failed: { seriesId: string; message: string }[] = [];
      const targets = reviewed.summary.applyItems;
      begin(targets.length);
      try {
        for (const batch of chunk(targets, SEASON_PASS_LIMIT)) {
          assertCurrent(true);
          const response = await api<unknown>("/series/season-pass/apply", {
            method: "POST",
            body: JSON.stringify({ version: 1, mode: reviewed.mode, specials: reviewed.specials, items: batch }),
          });
          const result = requireSeasonPassApplyEvidence(response, batch.map(item => item.seriesId), reviewed.mode, reviewed.specials);
          applied += result.applied;
          failed.push(...result.failed);
          completed += batch.length;
          advance(completed, targets.length);
        }
        assertCurrent(false, true);
        return { applied, failed };
      } finally { locked.current = false; selection.finishOperation(); }
    },
    onSuccess: ({ applied, failed }) => {
      if (!alive.current || !currentAdmin()) return;
      setReview(null);
      setNotice(
        t("residual.season_pass_applied_to_value0_series_value1_1ec0c6", { value0: applied, value1: failed.length ? t("residual.value0_changed_since_the_review_and_were_skipped_rev_de362a", { value0: failed.length }) : "" })
      );
    },
    onError: (error) => {
      if (!alive.current || !currentAdmin()) return;
      setReview(null);
      setNotice(t("libraryMassEdit.uncertainOutcome", { reason: errorText(error) }));
    },
    onSettled: () => { if (currentAdmin()) onDone(); },
  });

  const ownBusy = run.isPending || reviewPass.isPending || applyPass.isPending;
  const busy = selection.busy || ownBusy;
  const resetPreview = () => {
    setPreview(null);
    setNotice(null); setProgress(null);
  };
  const resetReview = () => {
    setReview(null);
    setNotice(null); setProgress(null);
  };
  return (
    <div
      role="region"
      aria-label={kind === "movie" ? t("libraryMassEdit.movieEditor") : t("libraryMassEdit.seriesEditor")}
      className="mt-2 flex w-full flex-col gap-2 rounded-panel border border-rule bg-raised px-3 py-2 text-ui"
    >
      <fieldset disabled={busy} className="contents">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-label uppercase tracking-label text-ink-3">{t("libraryMassEdit.editSelected")}</span>
        <SelectInput
          aria-label={t("libraryMassEdit.tagChange")}
          className="w-28"
          value={tagAction}
          onChange={(e) => {
            setTagAction(e.target.value as typeof tagAction);
            resetPreview();
          }}
        >
          <option value="none">{t("libraryMassEdit.tagsNoChange")}</option>
          <option value="add">{t("libraryMassEdit.addTag")}</option>
          <option value="remove">{t("libraryMassEdit.removeTag")}</option>
        </SelectInput>
        {tagAction !== "none" && (
          <SelectInput
            aria-label={t("libraryMassEdit.tag")}
            className="w-36"
            value={tagId}
            onChange={(e) => {
              setTagId(e.target.value);
              resetPreview();
            }}
          >
            <option value="">{t("libraryMassEdit.chooseATag")}</option>
            {(catalog.data?.catalog ?? []).map((tag) => (
              <option key={tag.id} value={String(tag.id)}>
                {tag.label}
              </option>
            ))}
          </SelectInput>
        )}
        <SelectInput
          aria-label={t("libraryMassEdit.representationProfile")}
          className="w-48"
          value={profile}
          onChange={(e) => {
            setProfile(e.target.value);
            resetPreview();
          }}
        >
          <option value="unchanged">{t("libraryMassEdit.profileNoChange")}</option>
          <option value="inherit">{t("libraryMassEdit.inheritTheDefaultProfile")}</option>
          {(profiles.data?.profiles ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </SelectInput>
        {kind === "series" && (
          <SelectInput
            aria-label={t("libraryMassEdit.seriesType")}
            className="w-36"
            value={seriesType}
            onChange={(e) => {
              setSeriesType(e.target.value);
              resetPreview();
            }}
          >
            <option value="unchanged">{t("libraryMassEdit.typeNoChange")}</option>
            <option value="standard">{t("libraryMassEdit.standard")}</option>
            <option value="daily">{t("libraryMassEdit.daily")}</option>
            <option value="anime">{t("libraryMassEdit.anime")}</option>
          </SelectInput>
        )}
        {preview ? (
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-ink-2">
              {t("libraryMassEdit.ofChange", { changed: preview.changed, length: ids.length, value: preview.failed.length ? t("residual.value0_would_fail_fed9bc", { value0: preview.failed.length }) : "" })}</span>
            <Button
              variant="primary"
              disabled={busy || !observe.mutationsAllowed || !ready || preview.changed === 0}
              onClick={() => run.mutate(false)}
            >{t("libraryMassEdit.applyTo", { changed: preview.changed })}
            </Button>
            <Button variant="ghost" onClick={resetPreview}>{t("libraryMassEdit.cancel")}</Button>
          </span>
        ) : (
          <Button variant="secondary" disabled={!ready || run.isPending} onClick={() => run.mutate(true)}>
            {run.isPending ? t("libraryMassEdit.checking") : t("libraryMassEdit.previewChanges")}
          </Button>
        )}
      </div>
      {preview?.profileImpact && <section aria-label={t("massProfileImpact.title")} className="space-y-2 border-t border-rule pt-2">
        <h3 className="text-ui font-semibold">{t("massProfileImpact.title")}</h3>
        <dl className="grid min-w-0 gap-2 text-meta sm:grid-cols-2">
          {([
            ["evaluatedTitles", "massProfileImpact.evaluated"],
            ["missingAfterTitles", "massProfileImpact.missing"],
            ["upgradeAfterTitles", "massProfileImpact.upgrade"],
            ["newlyMissingTitles", "massProfileImpact.newMissing"],
            ["newlyUpgradeTitles", "massProfileImpact.newUpgrade"],
            ["unknownTitles", "massProfileImpact.unknown"],
            ["blockedTitles", "massProfileImpact.blocked"],
          ] as const).map(([key, label]) => <div key={key} className="flex min-w-0 items-start justify-between gap-3">
            <dt className="break-words text-ink-3">{t(label)}</dt><dd className="shrink-0 font-medium">{formatNumber(preview.profileImpact![key])}</dd>
          </div>)}
        </dl>
        <p className="text-meta text-ink-3">{t("massProfileImpact.explanation")}</p>
      </section>}
      {preview && preview.failed.length > 0 && (
        <ul className="list-disc pl-5 text-ink-3">
          {preview.failed.slice(0, 5).map((f) => (
            <li key={f.id}>{f.message}</li>
          ))}
        </ul>
      )}
      {kind === "series" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-label uppercase tracking-label text-ink-3">{t("libraryMassEdit.seasonPass")}</span>
          <SelectInput
            aria-label={t("libraryMassEdit.monitorModeForSelectedSeries")}
            className="w-56"
            value={mode}
            onChange={(e) => {
              setMode(e.target.value as ReapplyMode);
              resetReview();
            }}
          >
            {REAPPLY_MODES().map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectInput>
          <SelectInput
            aria-label={t("libraryMassEdit.specialsForSelectedSeries")}
            className="w-48"
            value={specials}
            onChange={(e) => {
              setSpecials(e.target.value as SpecialsChoice);
              resetReview();
            }}
          >
            {SPECIALS_OPTIONS().map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectInput>
          {review ? (
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-ink-2">{describeSeasonPass(review.summary)}</span>
              <Button
                variant="primary"
                disabled={busy || !observe.mutationsAllowed || review.summary.changing === 0}
                onClick={() => applyPass.mutate(review)}
              >
                {applyPass.isPending ? t("libraryMassEdit.applying") : t("libraryMassEdit.applySeasonPass")}
              </Button>
              <Button variant="ghost" onClick={resetReview}>{t("libraryMassEdit.cancel")}</Button>
            </span>
          ) : (
            <Button
              variant="secondary"
              disabled={ids.length === 0 || reviewPass.isPending || (mode === "keep" && specials === "keep")}
              onClick={() => reviewPass.mutate()}
            >
              {reviewPass.isPending ? t("libraryMassEdit.reviewing") : t("libraryMassEdit.reviewSeasonPass")}
            </Button>
          )}
        </div>
      )}
      {review && review.summary.failed.length > 0 && (
        <p className="text-ink-3">
          {t("libraryMassEdit.seriesCouldNotBeReviewed", { length: review.summary.failed.length, message: review.summary.failed[0]?.message })}
        </p>
      )}
      </fieldset>
      {!observe.mutationsAllowed && <p role="status" className="text-meta text-ink-3">{t("libraryMassEdit.observeBlocked")}</p>}
      {(catalog.isError || profiles.isError) && <p role="alert" className="text-meta text-ink-3">
        {t("libraryMassEdit.catalogFailed")}
        <Button variant="ghost" disabled={busy} onClick={() => { void catalog.refetch(); void profiles.refetch(); }}>{t("common.retry")}</Button>
      </p>}
      {progress && <p role="status" className="text-meta text-ink-2">{t("libraryMassEdit.progress", progress)}</p>}
      {ownBusy && <Button variant="secondary" onClick={() => { stopped.current = true; }}>{t("libraryMassEdit.stopAfterBatch")}</Button>}
      {notice && (
        <p role="status" className="text-ink-2">
          {notice}
        </p>
      )}
    </div>
  );
}
