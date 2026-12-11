import { creatorArtworkUrl } from "../lib/creator-artwork.js";
import { statusLabel } from "../lib/status-catalog.js";
import type { CreatorRow, CreatorMediaRow, MediaDetailResponse } from "@mediarr/contracts/list-responses";
import { useState, type FormEvent } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDateTime, formatRelative, formatDate } from "../lib/format.js";
import { extractorFailureKind } from "../lib/extractor-failure.js";
import { creatorExtrasSummary, readCreatorExtras } from "../lib/creator-extras.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { YtDlpUpdateSettings } from "../components/YtDlpUpdateSettings.js";
import { sortBySize } from "../lib/size-sort.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  FormField,
  LedgerRow,
  PageHeader,
  Panel,
  PosterCard,
  PosterGrid,
  QueryErrorState,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { confirmAction } from "../components/ConfirmHost.js";







const diskSizeLabel = (size: number | null | undefined) =>
  typeof size === "number" && Number.isSafeInteger(size) && size >= 0
    ? formatBytes(size)
    : t("seriesPage.unknown");
const currentSize = (size: number | null | undefined) =>
  typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null;

type FutureMode = "discover" | "review" | "auto" | "auto-filtered" | "paused";
type HistoryMode = "future-only" | "review" | "newest" | "since" | "all" | "filtered";

const FUTURE_LABELS: Record<FutureMode, string> = {
  get discover() { return t("creatorMediaPage.discoverOnly"); },
  get review() { return t("creatorMediaPage.reviewBeforeAcquire"); },
  get auto() { return t("creatorMediaPage.autoAcquire"); },
  get "auto-filtered"() { return t("creatorMediaPage.autoFiltered"); },
  get paused() { return t("creatorMediaPage.paused"); },
};
const HISTORY_LABELS: Record<HistoryMode, string> = {
  get "future-only"() { return t("creatorMediaPage.futureOnly"); },
  get review() { return t("creatorMediaPage.reviewHistory"); },
  get newest() { return t("creatorMediaPage.newestN"); },
  get since() { return t("creatorMediaPage.sinceDate"); },
  get all() { return t("creatorMediaPage.fullHistory"); },
  get filtered() { return t("creatorMediaPage.filteredHistory"); },
};

function ExtractorDiagnostics({ detail }: { detail: string | undefined }) {
  const missing = detail?.includes("ENOENT");
  return (
    <div className="mt-2 text-meta">
      <p className="text-warning">
        {t("creatorMediaPage.discoveryAndAcquisitionNeedA", { value: missing ? t("creatorMediaPage.mediarrCannotFindYtDlp") : t("creatorMediaPage.mediarrCouldNotRunThe") })}</p>
      {detail && (
        <details className="mt-2 text-ink-3">
          <summary className="cursor-pointer">{t("creatorMediaPage.technicalDiagnostics")}</summary>
          <pre className="mt-1 whitespace-pre-wrap break-words text-meta">{detail}</pre>
        </details>
      )}
    </div>
  );
}

interface SourceFilter {
  titleIncludes?: string[];
  titleExcludes?: string[];
  typeExcludes?: string[];
  minDurationSeconds?: number;
  maxDurationSeconds?: number;
  sinceDate?: string;
  tagsInclude?: string[];
  tagsExclude?: string[];
  minHeight?: number;
  requireHdr?: boolean;
  videoCodecs?: string[];
  language?: string;
}
interface CreatorSource {
  id: string;
  label: string;
  locator: string;
  paused: boolean;
  lastCheckAt: string | null;
  nextCheckAt: string;
  lastError: string | null;
  filter: SourceFilter;
  policy: {
    futureMode: FutureMode;
    initialHistory: { kind: HistoryMode; count?: number; sinceDate?: string };
    representationProfileId?: string;
    upgrades?: "off" | "on";
    retention?: { keepLatest: number | null; maxAgeDays: number | null };
    liveArchival?: "final-vod" | "record";
    /** OM120: subtitles and description file; absent means neither. */
    extras?: unknown;
  };
  backfill: { processed: number; done: boolean } | null;
}

function positiveOrNull(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? "").trim();
  const n = Number(text);
  return text !== "" && Number.isInteger(n) && n > 0 ? n : null;
}

export function readCreatorFilter(data: FormData): SourceFilter {
  const filter: SourceFilter = {};
  for (const key of ["titleIncludes", "titleExcludes", "tagsInclude", "tagsExclude"] as const) {
    const values = String(data.get(key) ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (values.length) filter[key] = values;
  }
  for (const key of ["minDurationSeconds", "maxDurationSeconds"] as const) {
    const value = String(data.get(key) ?? "");
    if (value !== "") filter[key] = Number(value);
  }
  const excluded = data.getAll("typeExcludes").map(String);
  if (excluded.length) filter.typeExcludes = excluded;
  const since = String(data.get("filterSinceDate") ?? "");
  if (since) filter.sinceDate = since;
  const minHeight = String(data.get("minHeight") ?? "");
  if (minHeight) filter.minHeight = Number(minHeight);
  if (data.get("requireHdr") === "on") filter.requireHdr = true;
  const codecs = data.getAll("videoCodecs").map(String);
  if (codecs.length) filter.videoCodecs = codecs;
  const language = String(data.get("filterLanguage") ?? "").trim().toLowerCase();
  if (language) filter.language = language;
  return filter;
}

function FilterFields({
  id,
  disabled,
  initial = {},
}: {
  id: string;
  disabled: boolean;
  initial?: SourceFilter;
}) {
  return (
    <fieldset disabled={disabled} className="grid gap-3 rounded-panel border border-rule p-3">
      <legend className="px-1 text-meta font-medium">{t("creatorMediaPage.filtersForFutureItemsAnd")}</legend>
      <p className="text-meta text-ink-3">{t("creatorMediaPage.allRulesMustPassComma")}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField label={t("creatorMediaPage.titleContains")} htmlFor={`${id}-includes`}>
          <TextInput
            id={`${id}-includes`}
            name="titleIncludes"
            defaultValue={initial.titleIncludes?.join(", ") ?? ""}
            placeholder={t("creatorMediaPage.homelabTutorial")}
          />
        </FormField>
        <FormField label={t("creatorMediaPage.titleExcludes")} htmlFor={`${id}-excludes`}>
          <TextInput
            id={`${id}-excludes`}
            name="titleExcludes"
            defaultValue={initial.titleExcludes?.join(", ") ?? ""}
            placeholder={t("creatorMediaPage.trailerRecap")}
          />
        </FormField>
        <FormField label={t("creatorMediaPage.minimumDurationSeconds")} htmlFor={`${id}-min`}>
          <TextInput
            id={`${id}-min`}
            name="minDurationSeconds"
            type="number"
            min={0}
            max={604800}
            defaultValue={initial.minDurationSeconds ?? ""}
          />
        </FormField>
        <FormField label={t("creatorMediaPage.maximumDurationSeconds")} htmlFor={`${id}-max`}>
          <TextInput
            id={`${id}-max`}
            name="maxDurationSeconds"
            type="number"
            min={1}
            max={604800}
            defaultValue={initial.maxDurationSeconds ?? ""}
          />
        </FormField>
        <FormField label={t("creatorMediaPage.tagsContainAny")} htmlFor={`${id}-tags-in`}>
          <TextInput
            id={`${id}-tags-in`}
            name="tagsInclude"
            defaultValue={initial.tagsInclude?.join(", ") ?? ""}
            placeholder={t("creatorMediaPage.homelabUnraid")}
          />
        </FormField>
        <FormField label={t("creatorMediaPage.tagsExclude")} htmlFor={`${id}-tags-out`}>
          <TextInput
            id={`${id}-tags-out`}
            name="tagsExclude"
            defaultValue={initial.tagsExclude?.join(", ") ?? ""}
            placeholder="sponsored"
          />
        </FormField>
        <FormField label={t("creatorMediaPage.offeredAtLeast")} htmlFor={`${id}-height`}>
          <select
            id={`${id}-height`}
            name="minHeight"
            defaultValue={initial.minHeight ? String(initial.minHeight) : ""}
            className="min-h-11 w-full rounded-control border border-rule bg-canvas px-2 text-ui md:min-h-8"
          >
            <option value="">{t("creatorMediaPage.anyResolution")}</option>
            {[720, 1080, 1440, 2160].map((height) => (
              <option key={height} value={height}>
                {height}p
              </option>
            ))}
          </select>
        </FormField>
        <FormField label={t("creatorMediaPage.languageIsoCode")} htmlFor={`${id}-lang`}>
          <TextInput
            id={`${id}-lang`}
            name="filterLanguage"
            defaultValue={initial.language ?? ""}
            placeholder="en"
            maxLength={8}
          />
        </FormField>
        <FormField label={t("creatorMediaPage.publishedOnOrAfter")} htmlFor={`${id}-date`}>
          <TextInput
            id={`${id}-date`}
            name="filterSinceDate"
            type="date"
            defaultValue={initial.sinceDate ?? ""}
          />
        </FormField>
      </div>
      <div className="flex flex-wrap gap-3" role="group" aria-label={t("creatorMediaPage.requiredFormats")}>
        <label className="flex min-h-11 items-center gap-1 text-meta md:min-h-0">
          <input type="checkbox" name="requireHdr" defaultChecked={initial.requireHdr ?? false} />{t("creatorMediaPage.requireAnHdrFormat")}</label>
        {[
          ["av01", "AV1"],
          ["vp9", "VP9"],
          ["avc1", "H.264"],
        ].map(([codec, label]) => (
          <label key={codec} className="flex min-h-11 items-center gap-1 text-meta md:min-h-0">
            <input
              type="checkbox"
              name="videoCodecs"
              value={codec}
              defaultChecked={initial.videoCodecs?.includes(codec!) ?? false}
            />{t("creatorMediaPage.offers", { label })}
          </label>
        ))}
      </div>
      <p className="text-meta text-ink-3">{t("creatorMediaPage.tagResolutionHdrCodecAnd")}</p>
      <div className="flex flex-wrap gap-3" role="group" aria-label={t("creatorMediaPage.excludedContentTypes")}>
        {["short", "livestream", "premiere", "video", "vod", "audio", "clip", "unknown"].map(
          (kind) => (
            <label key={kind} className="flex items-center gap-1 text-meta">
              <input
                type="checkbox"
                name="typeExcludes"
                value={kind}
                defaultChecked={initial.typeExcludes?.includes(kind) ?? false}
              />{t("creatorMediaPage.exclude", { kind })}
            </label>
          )
        )}
      </div>
    </fieldset>
  );
}

function SubscriptionRow({ source, disabled }: { source: CreatorSource; disabled: boolean }) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [future, setFuture] = useState(source.policy.futureMode);
  const [history, setHistory] = useState(source.policy.initialHistory.kind);
  const [extras, setExtras] = useState(() => readCreatorExtras(source.policy.extras));
  const [itemState, setItemState] = useState("all");
  const [offset, setOffset] = useState(0);
  const [sizeSort, setSizeSort] = useSizeSort(`mediarr.creators.discovery.${source.id}.size-sort`);
  const items = useQuery({
    queryKey: ["creator-source-items", source.id, itemState, offset, sizeSort],
    queryFn: () =>
      api<{
        items: {
          id: string;
          title: string;
          state: string;
          reason: string | null;
          mediaId: string | null;
          sizeBytes?: number | null;
        }[];
        total: number;
      }>(
        `/creators/sources/${source.id}/items?offset=${offset}&sort=${sizeSort === "default" ? "newest" : `size-${sizeSort}`}${itemState === "all" ? "" : `&state=${itemState}`}`
      ),
    enabled: expanded,
    refetchInterval: expanded ? 15000 : false,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["creators"] });
    void qc.invalidateQueries({ queryKey: ["creator-sources"] });
    void qc.invalidateQueries({ queryKey: ["creator-source-items", source.id] });
  };
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/creators/sources/${source.id}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: refresh,
  });
  const backfill = useMutation({
    mutationFn: () => api(`/creators/sources/${source.id}/backfill`, { method: "POST" }),
    onSuccess: refresh,
  });
  const decide = useMutation({
    mutationFn: (input: { id: string; decision: string }) =>
      api(`/monitor/items/${input.id}/decision`, {
        method: "POST",
        body: JSON.stringify({ decision: input.decision }),
      }),
    onSuccess: refresh,
  });
  return (
    <div className="border-b border-rule py-4">
      <div className="flex flex-wrap items-center gap-2">
        <StateChip tone={source.paused ? "neutral" : source.lastError ? "danger" : "info"}>
          {source.paused ? t("creatorMediaPage.paused") : FUTURE_LABELS[source.policy.futureMode]}
        </StateChip>
        <span className="min-w-0 flex-1 break-all text-ui font-medium">{source.locator}</span>
        <Button onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded ? t("creatorMediaPage.close") : t("creatorMediaPage.manageReview")}
        </Button>
      </div>
      <p className="mt-1 text-meta text-ink-3">
        {source.lastCheckAt
          ? t("creatorMediaPage.lastChecked", { formatDateTime: formatDateTime(source.lastCheckAt) })
          : t("creatorMediaPage.notCheckedYet")}{" "}
        · {source.paused ? t("creatorMediaPage.discoveryIsPaused") : t("creatorMediaPage.next", { formatDateTime: formatDateTime(source.nextCheckAt) })}
        {source.backfill
          ? t("creatorMediaPage.historyProcessed", { processed: source.backfill.processed, value: source.backfill.done ? t("creatorMediaPage.complete") : t("creatorMediaPage.pending") })
          : ""}
      </p>
      <p className="mt-0.5 text-meta text-ink-3">{creatorExtrasSummary(readCreatorExtras(source.policy.extras))}</p>
      {source.lastError &&
        (source.lastError.includes("ENOENT") ? (
          <ExtractorDiagnostics detail={source.lastError} />
        ) : (
          // OM115: the cause in plain language, when it was seen, when the next attempt runs, raw text below
          <div role="alert" className="mt-1 text-meta">
            <p className="text-danger">
              {t(`om115.cause.${extractorFailureKind(source.lastError) ?? "unknown"}`)}
              {source.lastCheckAt ? ` ${t("om115.since", { ago: formatRelative(source.lastCheckAt) })}` : ""}
            </p>
            <p className="text-ink-2">
              {source.paused
                ? t("om115.pausedRecovery")
                : t("om115.nextAttempt", { when: formatDateTime(source.nextCheckAt) })}
            </p>
            <details className="mt-1 text-ink-3">
              <summary className="cursor-pointer">{t("creatorMediaPage.technicalDiagnostics")}</summary>
              <pre className="mt-1 whitespace-pre-wrap break-words text-meta">{source.lastError}</pre>
            </details>
          </div>
        ))}
      {expanded && (
        <div className="mt-4 grid gap-4">
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (disabled) return;
              const data = new FormData(event.currentTarget);
              save.mutate({
                futureMode: future,
                initialHistory: {
                  kind: history,
                  ...(history === "newest" ? { count: Number(data.get("count")) } : {}),
                  ...(history === "since" ? { sinceDate: String(data.get("sinceDate")) } : {}),
                },
                representation: String(data.get("representation")),
                filter: readCreatorFilter(data),
                upgrades: data.get("upgrades") ? "on" : "off",
                retention: {
                  keepLatest: positiveOrNull(data.get("keepLatest")),
                  maxAgeDays: positiveOrNull(data.get("maxAgeDays")),
                },
                liveArchival: data.get("liveArchival") ? "record" : "final-vod",
                extras,
              });
            }}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <FormField label={t("creatorMediaPage.futureItems")} htmlFor={`${source.id}-future`}>
                <SelectInput
                  id={`${source.id}-future`}
                  value={future}
                  onChange={(e) => setFuture(e.target.value as FutureMode)}
                  disabled={disabled}
                >
                  {Object.entries(FUTURE_LABELS).map(([mode, label]) => (
                    <option key={mode} value={mode}>
                      {label}
                    </option>
                  ))}
                </SelectInput>
              </FormField>
              <FormField label={t("creatorMediaPage.existingHistory")} htmlFor={`${source.id}-history`}>
                <SelectInput
                  id={`${source.id}-history`}
                  value={history}
                  onChange={(e) => setHistory(e.target.value as HistoryMode)}
                  disabled={disabled}
                >
                  {Object.entries(HISTORY_LABELS).map(([mode, label]) => (
                    <option key={mode} value={mode}>
                      {label}
                    </option>
                  ))}
                </SelectInput>
              </FormField>
              <FormField label={t("creatorMediaPage.representation")} htmlFor={`${source.id}-representation`}>
                <SelectInput
                  id={`${source.id}-representation`}
                  name="representation"
                  defaultValue={source.policy.representationProfileId ?? "archive"}
                  disabled={disabled}
                >
                  <option value="archive">{t("creatorMediaPage.archive")}</option>
                  <option value="compat">{t("creatorMediaPage.compatibility")}</option>
                  <option value="audio">{t("creatorMediaPage.audioOnly")}</option>
                </SelectInput>
              </FormField>
            </div>
            <label className="flex items-start gap-2 text-meta text-ink-2">
              <input
                type="checkbox"
                name="upgrades"
                className="mt-0.5"
                defaultChecked={source.policy.upgrades === "on"}
                disabled={disabled}
              />
              <span>{t("creatorMediaPage.upgradeRecentItems")}<span className="block text-meta text-ink-3">{t("creatorMediaPage.reDownloadAnItemFrom")}</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-meta text-ink-2">
              <input
                type="checkbox"
                name="liveArchival"
                className="mt-0.5"
                defaultChecked={source.policy.liveArchival === "record"}
                disabled={disabled}
              />
              <span>{t("creatorMediaPage.recordStreamsWhileTheyAre")}<span className="block text-meta text-ink-3">{t("creatorMediaPage.offALivestreamIsDownloaded")}</span>
              </span>
            </label>
            <fieldset className="grid gap-2 text-meta text-ink-2" disabled={disabled}>
              <legend className="mb-1 font-medium">{t("creatorExtras.legend")}</legend>
              <p className="text-ink-3">{t("creatorExtras.chaptersAlways")}</p>
              <div className="flex flex-wrap gap-x-6 gap-y-2">
                <Toggle
                  id={`${source.id}-extras-subtitles`}
                  label={t("creatorExtras.subtitlesToggle")}
                  checked={extras.subtitles}
                  disabled={disabled}
                  onChange={(subtitles) => setExtras((current) => ({ ...current, subtitles }))}
                />
                <Toggle
                  id={`${source.id}-extras-description`}
                  label={t("creatorExtras.descriptionToggle")}
                  checked={extras.description}
                  disabled={disabled}
                  onChange={(description) => setExtras((current) => ({ ...current, description }))}
                />
              </div>
              <p className="text-ink-3">{t("creatorExtras.futureOnly")}</p>
            </fieldset>
            <fieldset className="grid gap-2 text-meta text-ink-2 sm:grid-cols-2">
              <legend className="mb-1 font-medium">{t("creatorMediaPage.retentionEmptyKeepsEverything")}</legend>
              <FormField label={t("creatorMediaPage.keepNewestItems")} htmlFor={`${source.id}-keep-latest`}>
                <TextInput
                  id={`${source.id}-keep-latest`}
                  name="keepLatest"
                  type="number"
                  min={1}
                  inputMode="numeric"
                  defaultValue={source.policy.retention?.keepLatest ?? ""}
                  disabled={disabled}
                />
              </FormField>
              <FormField label={t("creatorMediaPage.keepItemsNewerThanDays")} htmlFor={`${source.id}-max-age`}>
                <TextInput
                  id={`${source.id}-max-age`}
                  name="maxAgeDays"
                  type="number"
                  min={1}
                  inputMode="numeric"
                  defaultValue={source.policy.retention?.maxAgeDays ?? ""}
                  disabled={disabled}
                />
              </FormField>
              <p className="text-meta text-ink-3 sm:col-span-2">{t("creatorMediaPage.olderDownloadsGoToThe")}</p>
            </fieldset>
            {history === "newest" && (
              <TextInput
                name="count"
                aria-label={t("creatorMediaPage.historyItemCount")}
                type="number"
                min={1}
                max={10000}
                defaultValue={source.policy.initialHistory.count ?? 10}
                disabled={disabled}
                required
              />
            )}
            {history === "since" && (
              <TextInput
                name="sinceDate"
                aria-label={t("creatorMediaPage.historySinceDate")}
                type="date"
                defaultValue={source.policy.initialHistory.sinceDate ?? ""}
                disabled={disabled}
                required
              />
            )}
            <FilterFields id={source.id} initial={source.filter} disabled={disabled} />
            <p className="text-meta text-ink-3">{t("creatorMediaPage.saveChangesFirstStartingHistory")}</p>
            <div className="flex gap-2">
              <Button type="submit" disabled={disabled || save.isPending}>{t("creatorMediaPage.saveSubscription")}</Button>
              <Button
                onClick={() => backfill.mutate()}
                disabled={
                  disabled ||
                  source.paused ||
                  source.policy.initialHistory.kind === "future-only" ||
                  backfill.isPending ||
                  save.isPending
                }
              >{t("creatorMediaPage.startSavedHistory")}</Button>
            </div>
          </form>
          {save.isSuccess && (
            <p role="status" className="text-meta text-success">{t("creatorMediaPage.subscriptionSaved")}</p>
          )}
          {backfill.isSuccess && (
            <p role="status" className="text-meta text-success">{t("creatorMediaPage.historyQueued")}</p>
          )}
          {[save, backfill, decide].map((mutation, i) =>
            mutation.isError ? (
              <p key={i} role="alert" className="text-meta text-danger">
                {mutation.error.message}
              </p>
            ) : null
          )}
          <SectionLabel>{t("creatorMediaPage.discoveries")}</SectionLabel>
          <div className="flex flex-wrap items-center gap-2">
            <SizeSort
              label={t("creatorMediaPage.discoverySort")}
              defaultLabel={t("residual.newest_discoveries_b45699")}
              value={sizeSort}
              onChange={(order) => {
                setSizeSort(order);
                setOffset(0);
              }}
            />
            <SelectInput
              aria-label={t("creatorMediaPage.discoveryState")}
              value={itemState}
              onChange={(event) => {
                setItemState(event.target.value);
                setOffset(0);
              }}
            >
              <option value="all">{t("creatorMediaPage.allStates")}</option>
              <option value="review">{t("creatorMediaPage.needsReview")}</option>
              <option value="skipped">{t("creatorMediaPage.filteredOut")}</option>
              <option value="discovered">{t("creatorMediaPage.discoverOnly")}</option>
            </SelectInput>
            <Button
              disabled={offset === 0 || items.isFetching}
              onClick={() => setOffset(Math.max(0, offset - 100))}
            >{t("creatorMediaPage.previous")}</Button>
            <Button
              disabled={!items.data || offset + 100 >= items.data.total || items.isFetching}
              onClick={() => setOffset(offset + 100)}
            >{t("creatorMediaPage.next2")}</Button>
            {items.data && (
              <span className="text-meta text-ink-3">
                {t("creatorMediaPage.of", { value: items.data.total === 0 ? 0 : offset + 1, min: Math.min(offset + 100, items.data.total), total: items.data.total })}
              </span>
            )}
          </div>
          {items.isPending ? (
            <p role="status">{t("creatorMediaPage.loadingDiscoveries")}</p>
          ) : items.isError ? (
            <QueryErrorState error={items.error} onRetry={() => void items.refetch()} />
          ) : items.data.items.length === 0 ? (
            <p className="text-meta text-ink-3">{t("creatorMediaPage.noDiscoveriesYet")}</p>
          ) : (
            items.data.items.map((item) => (
              <LedgerRow
                key={item.id}
                state={
                  <StateChip tone={item.state === "review" ? "warning" : "neutral"}>
                    {item.state}
                  </StateChip>
                }
                metrics={
                  item.state === "review" ? (
                    <div className="flex gap-2">
                      <Button
                        disabled={disabled || decide.isPending}
                        onClick={() => decide.mutate({ id: item.id, decision: "accept" })}
                      >{t("creatorMediaPage.acquire")}</Button>
                      <Button
                        disabled={disabled || decide.isPending}
                        onClick={() => decide.mutate({ id: item.id, decision: "ignore" })}
                      >{t("creatorMediaPage.ignore")}</Button>
                    </div>
                  ) : undefined
                }
              >
                <p className="text-ui">
                  {item.mediaId ? (
                    <Link
                      to="/creator-media/$id"
                      params={{ id: item.mediaId }}
                      className="text-accent underline"
                    >
                      {item.title}
                    </Link>
                  ) : (
                    item.title
                  )}
                </p>
                <p data-field="size" className="text-meta text-ink-2">{t("creatorMediaPage.totalSize", { diskSizeLabel: diskSizeLabel(item.sizeBytes) })}
                </p>
                {item.reason && <p className="text-meta text-ink-3">{item.reason}</p>}
              </LedgerRow>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function useEffectGate() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const disabled =
    !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const reason = !isAdmin
    ? t("creatorMediaPage.administratorAccessIsRequiredFor")
    : observe.data?.observe
      ? t("creatorMediaPage.shadowObserveIsActiveSubscription")
      : t("creatorMediaPage.runtimeEffectStateMustBe");
  return { disabled, reason, observing: observe.data?.observe === true };
}

function duration(seconds: number | null): string | null {
  if (seconds == null) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

function mediaState(media: CreatorMediaRow) {
  if (media.file_asset_id) return <StateChip tone="success">{t("creatorMediaPage.onDisk")}</StateChip>;
  if (media.wanted === 1) return <StateChip tone="wanted">{t("creatorMediaPage.wanted")}</StateChip>;
  if (media.live_status === "is_live") return <StateChip tone="danger">{t("creatorMediaPage.live")}</StateChip>;
  if (media.live_status === "is_upcoming") return <StateChip tone="info">{t("creatorMediaPage.upcoming")}</StateChip>;
  return <StateChip tone="neutral">{t("creatorMediaPage.discovered")}</StateChip>;
}

export function CreatorsPage() {
  const [sizeSort, setSizeSort] = useSizeSort("mediarr.creators.size-sort");
  const qc = useQueryClient();
  const gate = useEffectGate();
  const sources = useQuery({
    queryKey: ["creator-sources"],
    queryFn: () => api<{ sources: CreatorSource[] }>("/creators/sources"),
    refetchInterval: 15000,
  });
  const extractor = useQuery({
    queryKey: ["creator-extractor"],
    queryFn: () =>
      api<{ reachable: boolean; version: string | null; detail?: string; checkedAt: string; stale?: boolean; releaseAgeDays?: number | null }>(
        "/creators/extractor"
      ),
    staleTime: 60000,
  });
  const creators = useQuery({
    queryKey: ["creators"],
    queryFn: () => api<{ creators: CreatorRow[] }>("/creators"),
  });
  const [futureMode, setFutureMode] = useState<FutureMode>("review");
  const [historyMode, setHistoryMode] = useState<HistoryMode>("future-only");
  const [representation, setRepresentation] = useState("archive");
  const [notice, setNotice] = useState<string | null>(null);
  const [addedMedia, setAddedMedia] = useState<string | null>(null);

  const subscribe = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api<{ sourceId: string; sourceType: string; existed?: boolean }>("/creators/subscribe", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: (result, variables) => {
      setNotice(
        result.existed
          ? t("residual.this_subscription_already_exists_manage_its_policy_b_995413")
          : variables.futureMode === "paused"
            ? t("residual.subscription_created_and_paused_discovery_will_start_a0b868")
            : t("residual.subscription_created_the_shared_monitor_will_discove_65a47c")
      );
      void qc.invalidateQueries({ queryKey: ["creators"] });
      void qc.invalidateQueries({ queryKey: ["creator-sources"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const addSingle = useMutation({
    mutationFn: (body: { url: string; representation: string }) =>
      api<{ mediaId: string; queued: boolean; probed: boolean }>("/creator-media", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: (result) => {
      setNotice(
        t("residual.media_accepted_value0_acquisition_is_queued_7af461", { value0: result.probed ? t("residual.with_provider_metadata_c98047") : "" })
      );
      setAddedMedia(result.mediaId);
      void qc.invalidateQueries({ queryKey: ["creators"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });

  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("creatorMediaPage.library")}
        title={t("creatorMediaPage.creatorsWebMedia")}
        subtitle={t("creatorMediaPage.monitorChannelsAndPlaylistsWith")}
      />
      {gate.observing && (
        <p className="mt-5 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-warning">{t("creatorMediaPage.shadowObserveIsActiveExisting")}</p>
      )}
      {notice && (
        <p role="status" className="mt-5 border-l-4 border-info bg-info/10 px-3 py-2 text-ui">
          {notice}
        </p>
      )}
      {addedMedia && (
        <Link
          to="/creator-media/$id"
          params={{ id: addedMedia }}
          className="mt-2 inline-block text-meta text-accent underline"
        >{t("creatorMediaPage.openMediaAndAcquisitionDiagnostics")}</Link>
      )}
      <div className="mt-5 flex flex-wrap items-center gap-2 text-meta">
        <StateChip tone={extractor.data?.reachable ? "success" : "warning"}>
          {extractor.isPending
            ? t("creatorMediaPage.checkingExtractor")
            : extractor.isError
              ? t("creatorMediaPage.extractorStatusUnknown")
              : extractor.data?.reachable
                ? `yt-dlp ${extractor.data.version ?? t("residual.version_unknown_ff5a99")}`
                : t("creatorMediaPage.extractorUnavailable")}
        </StateChip>
        <Button onClick={() => void extractor.refetch()} disabled={extractor.isFetching}>{t("creatorMediaPage.recheckExtractor")}</Button>
      </div>
      {extractor.data?.reachable === false && (
        <ExtractorDiagnostics detail={extractor.data.detail} />
      )}
      {extractor.data?.reachable && extractor.data.stale && (
        <p role="status" className="mt-2 border-l-2 border-warning pl-3 text-meta">{t("creatorMediaPage.thisYtDlpReleaseIs", { releaseAgeDays: extractor.data.releaseAgeDays })}</p>
      )}
      <YtDlpUpdateSettings />
      {extractor.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">{t("creatorMediaPage.unableToCheckTheExtractor", { message: extractor.error.message })}
        </p>
      )}
      <p className="mt-2 text-meta text-ink-3">{t("creatorMediaPage.chooseOneDesiredOutputPer")}</p>

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Panel
          title={t("creatorMediaPage.subscribeToAChannelOr")}
          description={t("creatorMediaPage.subscriptionNeverMeansDownloadEverything")}
        >
          <form
            className="grid gap-4"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              if (gate.disabled) return;
              const data = new FormData(event.currentTarget);
              const url = String(data.get("url") ?? "").trim();
              if (!url) return;
              const initialHistory: Record<string, unknown> = { kind: historyMode };
              if (historyMode === "newest")
                initialHistory.count = Math.max(1, Number(data.get("count") ?? 10));
              if (historyMode === "since")
                initialHistory.sinceDate = String(data.get("sinceDate") ?? "");
              subscribe.mutate({
                url,
                futureMode,
                initialHistory,
                representation,
                filter: readCreatorFilter(data),
              });
            }}
          >
            <FormField
              label={t("creatorMediaPage.channelHandlePlaylistUrl")}
              htmlFor="creator-source-url"
              hint={t("creatorMediaPage.aSingleVideoBelongsIn")}
            >
              <TextInput
                id="creator-source-url"
                name="url"
                type="text"
                placeholder="https://www.youtube.com/@creator or @creator"
                disabled={gate.disabled}
              />
            </FormField>
            <div className="grid gap-3 sm:grid-cols-3">
              <FormField label={t("creatorMediaPage.futureItems")} htmlFor="creator-future">
                <SelectInput
                  id="creator-future"
                  value={futureMode}
                  onChange={(event) => setFutureMode(event.target.value as FutureMode)}
                  disabled={gate.disabled}
                >
                  {Object.entries(FUTURE_LABELS).map(([mode, label]) => (
                    <option key={mode} value={mode}>
                      {label}
                    </option>
                  ))}
                </SelectInput>
              </FormField>
              <FormField label={t("creatorMediaPage.existingHistory")} htmlFor="creator-history">
                <SelectInput
                  id="creator-history"
                  value={historyMode}
                  onChange={(event) => setHistoryMode(event.target.value as HistoryMode)}
                  disabled={gate.disabled}
                >
                  {Object.entries(HISTORY_LABELS).map(([mode, label]) => (
                    <option key={mode} value={mode}>
                      {label}
                    </option>
                  ))}
                </SelectInput>
              </FormField>
              <FormField label={t("creatorMediaPage.representation")} htmlFor="creator-representation">
                <SelectInput
                  id="creator-representation"
                  value={representation}
                  onChange={(event) => setRepresentation(event.target.value)}
                  disabled={gate.disabled}
                >
                  <option value="archive">{t("creatorMediaPage.archive")}</option>
                  <option value="compat">{t("creatorMediaPage.compatibility")}</option>
                  <option value="audio">{t("creatorMediaPage.audioOnly")}</option>
                </SelectInput>
              </FormField>
            </div>
            {historyMode === "newest" && (
              <TextInput
                name="count"
                type="number"
                min={1}
                defaultValue="10"
                aria-label={t("creatorMediaPage.numberOfNewestItems")}
                disabled={gate.disabled}
              />
            )}
            {historyMode === "since" && (
              <TextInput
                name="sinceDate"
                type="date"
                aria-label={t("creatorMediaPage.backfillSinceDate")}
                disabled={gate.disabled}
              />
            )}
            <FilterFields id="creator-new-filter" disabled={gate.disabled} />
            <Button
              type="submit"
              variant="primary"
              disabled={gate.disabled || subscribe.isPending}
              title={gate.disabled ? gate.reason : undefined}
            >
              {subscribe.isPending ? t("creatorMediaPage.subscribing") : t("creatorMediaPage.createSubscription")}
            </Button>
          </form>
        </Panel>

        <Panel
          title={t("creatorMediaPage.acquireOneMediaUrl")}
          description={t("creatorMediaPage.useTheSameJournaledCreator")}
        >
          <form
            className="grid gap-4"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              if (gate.disabled) return;
              const data = new FormData(event.currentTarget);
              const url = String(data.get("url") ?? "").trim();
              if (url)
                addSingle.mutate({
                  url,
                  representation: String(data.get("representation") ?? "archive"),
                });
            }}
          >
            <FormField label={t("creatorMediaPage.mediaUrl")} htmlFor="creator-media-url">
              <TextInput
                id="creator-media-url"
                name="url"
                type="url"
                placeholder="https://www.youtube.com/watch?v=…"
                disabled={gate.disabled}
              />
            </FormField>
            <FormField label={t("creatorMediaPage.representation")} htmlFor="creator-single-representation">
              <SelectInput
                id="creator-single-representation"
                name="representation"
                defaultValue="archive"
                disabled={gate.disabled}
              >
                <option value="archive">{t("creatorMediaPage.archive")}</option>
                <option value="compat">{t("creatorMediaPage.compatibility")}</option>
                <option value="audio">{t("creatorMediaPage.audioOnly")}</option>
              </SelectInput>
            </FormField>
            <Button
              type="submit"
              variant="primary"
              disabled={gate.disabled || addSingle.isPending}
              title={gate.disabled ? gate.reason : undefined}
            >
              {addSingle.isPending ? t("creatorMediaPage.inspecting") : t("creatorMediaPage.acquireMedia")}
            </Button>
          </form>
        </Panel>
      </div>

      <section className="mt-9">
        <SectionLabel>{t("creatorMediaPage.subscriptionsDiscoveryReview")}</SectionLabel>
        {sources.isPending ? (
          <p role="status">{t("creatorMediaPage.loadingSubscriptions")}</p>
        ) : sources.isError ? (
          <QueryErrorState error={sources.error} onRetry={() => void sources.refetch()} />
        ) : sources.data.sources.length === 0 ? (
          <p className="py-4 text-meta text-ink-3">{t("creatorMediaPage.noSubscriptionsConfigured")}</p>
        ) : (
          sources.data.sources.map((source) => (
            <SubscriptionRow key={source.id} source={source} disabled={gate.disabled} />
          ))
        )}
      </section>
      <section className="mt-9">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <SectionLabel
            trailing={creators.data ? String(creators.data.creators.length) : undefined}
          >{t("creatorMediaPage.creators")}</SectionLabel>
          <SizeSort
            label={t("creatorMediaPage.creatorSort")}
            defaultLabel="Name"
            value={sizeSort}
            onChange={setSizeSort}
          />
        </div>
        {creators.isPending ? (
          <p className="py-8 text-center text-sm text-ink-3">{t("creatorMediaPage.loadingCreators")}</p>
        ) : creators.isError ? (
          <QueryErrorState error={creators.error} onRetry={() => void creators.refetch()} />
        ) : creators.data.creators.length === 0 ? (
          <EmptyState
            title={t("creatorMediaPage.noCreatorsDiscoveredYet")}
            description={t("creatorMediaPage.createASubscriptionAboveA")}
          />
        ) : (
          <PosterGrid>
            {sortBySize(
              creators.data.creators,
              sizeSort,
              (row) => currentSize(row.sizeBytes),
              (row) => row.identity_id
            ).map((creator) => (
              <Link
                key={creator.identity_id}
                to="/creators/$id"
                params={{ id: creator.identity_id }}
                className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  title={creator.name}
                  subtitle={[t("residual.total_size_value0_8ed7ce", { value0: diskSizeLabel(creator.sizeBytes) }), creator.handle, creator.provider].filter(Boolean).join(" · ")}
                  posterUrl={creatorArtworkUrl(creator.posterUrl, creator.identity_id)}
                  state={
                    creator.monitored === 1 ? (
                      <StateChip tone="wanted">{t("creatorMediaPage.monitored")}</StateChip>
                    ) : (
                      <StateChip tone="neutral">{t("creatorMediaPage.off")}</StateChip>
                    )
                  }
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      </section>
    </div>
  );
}

export function CreatorDetailPage() {
  const { id } = useParams({ from: "/creators/$id" });
  const detail = useQuery({
    queryKey: ["creator", id],
    queryFn: () => api<{ creator: CreatorRow; media: CreatorMediaRow[] }>(`/creators/${id}`),
  });
  if (detail.isPending)
    return <div className="mx-auto max-w-6xl px-5 py-10 text-ink-3">{t("creatorMediaPage.loadingCreator")}</div>;
  if (detail.isError)
    return (
      <div className="mx-auto max-w-6xl px-5 py-8">
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      </div>
    );
  const creator = detail.data.creator;
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
      <Breadcrumb
        items={[{ label: t("creatorMediaPage.creatorsWebMedia"), href: "/creators" }, { label: creator.name }]}
      />
      <DetailHero
        title={creator.name}
        posterUrl={creatorArtworkUrl(creator.posterUrl, creator.identity_id)}
        backdropUrl={creatorArtworkUrl(creator.backdropUrl, creator.identity_id, "backdrop")}
        overview={creator.description}
        meta={
          <span className="text-xs text-ink-3">
            {[
              creator.handle,
              creator.provider,
              t("residual.value0_media_items_372b32", { value0: detail.data.media.length }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        }
        state={
          creator.monitored === 1 ? (
            <StateChip tone="wanted">{t("creatorMediaPage.monitored")}</StateChip>
          ) : (
            <StateChip tone="neutral">{t("creatorMediaPage.off")}</StateChip>
          )
        }
      />
      <section className="mt-8">
        <SectionLabel trailing={String(detail.data.media.length)}>{t("creatorMediaPage.media")}</SectionLabel>
        {detail.data.media.length === 0 ? (
          <EmptyState
            title={t("creatorMediaPage.nothingDiscoveredYet")}
            description={t("creatorMediaPage.theSourceIsKnownBut")}
          />
        ) : (
          <PosterGrid dense>
            {detail.data.media.map((media) => (
              <Link
                key={media.identity_id}
                to="/creator-media/$id"
                params={{ id: media.identity_id }}
                className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  title={media.title}
                  subtitle={[
                    statusLabel(media.content_kind),
                    duration(media.duration_seconds),
                    media.published_at ? formatDate(media.published_at) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  posterUrl={creatorArtworkUrl(media.posterUrl, media.identity_id)}
                  state={mediaState(media)}
                  aspect="video"
                  badge={duration(media.duration_seconds)}
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      </section>
    </div>
  );
}

export function CreatorMediaDetailPage() {
  const { id } = useParams({ from: "/creator-media/$id" });
  const gate = useEffectGate();
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ["creator-media", id],
    queryFn: () => api<MediaDetailResponse>(`/creator-media/${id}`),
  });
  const acquire = useMutation({
    mutationFn: (resetFailure: boolean) =>
      api(`/creator-media/${id}/acquire`, {
        method: "POST",
        body: JSON.stringify({ resetFailure }),
      }),
    onSuccess: async () => {
      setNotice(t("residual.acquisition_queued_follow_progress_in_activity_4f9a2a"));
      await qc.invalidateQueries({ queryKey: ["creator-media", id] });
    },
    onError: (error: Error) => setNotice(error.message),
  });
  if (detail.isPending)
    return <div className="mx-auto max-w-6xl px-5 py-10 text-ink-3">{t("creatorMediaPage.loadingCreatorMedia")}</div>;
  if (detail.isError)
    return (
      <div className="mx-auto max-w-6xl px-5 py-8">
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      </div>
    );
  const media = detail.data.media;
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
      <Breadcrumb
        items={[{ label: t("creatorMediaPage.creatorsWebMedia"), href: "/creators" }, { label: media.title }]}
      />
      <DetailHero
        title={media.title}
        overview={media.description}
        meta={
          <span className="text-xs text-ink-3">
            {[
              statusLabel(media.content_kind),
              media.language,
              duration(media.duration_seconds),
              media.published_at ? formatDateTime(media.published_at) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        }
        state={mediaState(media)}
        actions={
          !media.file_asset_id ? (
            <Button
              variant="primary"
              onClick={() => acquire.mutate(false)}
              disabled={gate.disabled || acquire.isPending || detail.data.failure?.permanent === 1}
              title={gate.disabled ? gate.reason : undefined}
            >
              {acquire.isPending ? t("creatorMediaPage.queueing") : t("creatorMediaPage.acquire")}
            </Button>
          ) : undefined
        }
      />
      {gate.observing && (
        <p className="mt-5 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-warning">{t("creatorMediaPage.shadowObserveIsActiveInspection")}</p>
      )}
      {notice && (
        <p role="status" className="mt-5 border-l-4 border-info bg-info/10 px-3 py-2 text-ui">
          {notice}
        </p>
      )}
      {detail.data.failure && (
        <div className="mt-6 border-l-4 border-danger bg-danger/10 px-4 py-3">
          <p className="font-medium">
            {detail.data.failure.kind}
            {detail.data.failure.permanent === 1 ? t("creatorMediaPage.permanent") : t("creatorMediaPage.retryable")}
          </p>
          <p className="mt-1 text-ui text-ink-2">{detail.data.failure.last_error}</p>
          <p className="mt-1 text-meta text-ink-3">
            {t("creatorMediaPage.attemptS", { attempts: detail.data.failure.attempts, value: detail.data.failure.next_retry_at
              ? t("residual.next_value0_cf8361", { value0: formatDateTime(detail.data.failure.next_retry_at) })
              : "" })}
          </p>
          <p className="mt-2 text-meta text-ink-2">
            {detail.data.failure.kind === "auth-required" ||
            detail.data.failure.kind === "age-restricted"
              ? t("creatorMediaPage.verifyThatThisMediaIs")
              : detail.data.failure.kind === "deleted"
                ? t("creatorMediaPage.verifyThatTheOriginalMedia")
                : detail.data.failure.kind === "rate-limited"
                  ? t("creatorMediaPage.waitForTheProviderLimit")
                  : t("creatorMediaPage.checkTheExtractorHealthAnd")}
          </p>
          <Button
            className="mt-2"
            onClick={async () => {
              if (
                (await confirmAction(
                  t("creatorMediaPage.retryThisMediaAfterResolving")
                ))
              )
                acquire.mutate(true);
            }}
            disabled={gate.disabled || acquire.isPending}
          >{t("creatorMediaPage.causeResolvedRetry")}</Button>
        </div>
      )}
      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <section>
          <SectionLabel trailing={detail.data.effectivePolicy.action}>{t("creatorMediaPage.effectiveSourcePolicy")}</SectionLabel>
          {detail.data.effectivePolicy.explanation.length === 0 ? (
            <p className="text-ui text-ink-3">{t("creatorMediaPage.noActiveSourceMembershipExplains")}</p>
          ) : (
            detail.data.effectivePolicy.explanation.map((item) => (
              <LedgerRow
                key={item.sourceId}
                state={
                  <StateChip
                    tone={
                      item.action === "auto-acquire"
                        ? "success"
                        : item.action === "review"
                          ? "warning"
                          : "neutral"
                    }
                  >
                    {item.action}
                  </StateChip>
                }
              >
                <p className="text-ui font-medium">{item.label || item.sourceKind}</p>
                <p className="text-meta text-ink-3">{item.reason}</p>
              </LedgerRow>
            ))
          )}
        </section>
        <section>
          <SectionLabel trailing={String(detail.data.memberships.length)}>{t("creatorMediaPage.sourceMemberships")}</SectionLabel>
          {detail.data.memberships.map((membership) => (
            <LedgerRow
              key={`${membership.source_id}:${membership.source_kind}`}
              state={
                <StateChip tone={membership.removed_at ? "neutral" : "info"}>
                  {membership.removed_at ? t("creatorMediaPage.removed") : t("creatorMediaPage.active")}
                </StateChip>
              }
            >
              <p className="text-ui font-medium">{membership.source_kind}</p>
              <p className="text-meta text-ink-3">{t("creatorMediaPage.observed", { formatDateTime: formatDateTime(membership.observed_at) })}
              </p>
            </LedgerRow>
          ))}
        </section>
      </div>
      <section className="mt-8">
        <SectionLabel trailing={String(detail.data.snapshots.length)}>{t("creatorMediaPage.extractionEvidence")}</SectionLabel>
        {detail.data.snapshots.length === 0 ? (
          <p className="text-ui text-ink-3">{t("creatorMediaPage.noExtractionSnapshotYet")}</p>
        ) : (
          detail.data.snapshots.slice(0, 10).map((snapshot) => (
            <LedgerRow key={snapshot.id} metrics={formatDateTime(snapshot.captured_at)}>
              <p className="text-ui">{snapshot.selected_format || t("creatorMediaPage.formatNotRecorded")}</p>
              <p className="text-meta text-ink-3">{t("creatorMediaPage.extractorPolicy", { extractor_version: snapshot.extractor_version || t("comicsPage.unknown"), policy_version: snapshot.policy_version || t("comicsPage.unknown") })}
              </p>
            </LedgerRow>
          ))
        )}
      </section>
    </div>
  );
}
