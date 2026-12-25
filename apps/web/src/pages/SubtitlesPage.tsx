import { useEffect, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { JobFeedback } from "../components/JobFeedback.js";
import { SubtitleProfiles } from "../components/SubtitleProfiles.js";
import { SubtitleDomainDefaults } from "../components/SubtitleDomainDefaults.js";
import { SubtitleProviders, useSubtitleProviders } from "../components/SubtitleProviders.js";
import { SubtitleTranslationProviders } from "../components/SubtitleTranslationProviders.js";
import { SubtitleWorkbench } from "../components/SubtitleWorkbench.js";
import {
  Button,
  EmptyState,
  PageHeader,
  Panel,
  SectionLabel,
  StateChip,
} from "../components/ui/index.js";
import { api } from "../lib/api.js";
import { subtitleMatrix, type SubtitleCell } from "../lib/subtitle-matrix.js";
import { UiIcon } from "../components/UiIcon.js";
import { formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { subtitleNoticeNeedsProfile, subtitleNoticeText } from "../lib/subtitle-notice.js";

type SubtitleTab = "wanted" | "providers" | "profiles" | "advanced";
const TABS: readonly { id: SubtitleTab; label: MessageKey }[] = [
  { id: "wanted", label: "subtitlesPage.tab.wanted" },
  { id: "providers", label: "subtitlesPage.tab.providers" },
  { id: "profiles", label: "subtitlesPage.tab.profiles" },
  { id: "advanced", label: "subtitlesPage.tab.advanced" },
];

interface WantedSummary {
  sweptAt: string | null;
  wantedTotal?: number;
  placed?: number;
  providersConfigured?: number;
  wanted?: { mediaPath: string; reason: string }[];
}

interface WantedTarget {
  mediaFileAssetId: string;
  mediaPath: string;
  mediaTitle: string;
  language: string;
  forced: "no" | "also" | "only";
  hearingImpaired: "no" | "also" | "only";
  minScore: number;
  cutoffScore: number;
  reason: string;
  existingScore: number | null;
}

interface WantedTargetsResponse {
  profile: { id: string; name: string } | null;
  targets: WantedTarget[];
  notice?: string;
  noticeCode?: string;
}

function tabFromHash(hash: string): SubtitleTab {
  const value = hash.replace(/^#/, "");
  return TABS.some((tab) => tab.id === value) ? (value as SubtitleTab) : "wanted";
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

const CELL_ICON: Record<SubtitleCell, { icon: string; tone: string; label: MessageKey }> = {
  missing: { icon: "radio_button_unchecked", tone: "text-warning", label: "subtitlesPage.matrix.missing" },
  upgrade: { icon: "arrow_upward", tone: "text-info", label: "subtitlesPage.matrix.upgrade" },
  ok: { icon: "check", tone: "text-success", label: "subtitlesPage.matrix.ok" },
};

function SubtitleMatrixTable({ targets }: { targets: WantedTarget[] }) {
  const matrix = subtitleMatrix(targets);
  return (
    <div
      role="region"
      tabIndex={0}
      aria-label={t("subtitlesPage.matrix.label")}
      className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <table className="w-full border-collapse text-meta">
        <thead>
          <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
            <th className="py-1.5 pr-3 text-left font-medium">{t("subtitlesPage.matrix.title")}</th>
            {matrix.languages.map((language) => (
              <th key={language} className="w-16 px-2 py-1.5 text-center font-medium">
                {language}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {matrix.rows.map((row) => (
            <tr key={row.mediaFileAssetId} className="border-b border-rule last:border-b-0">
              <th scope="row" className="max-w-80 truncate py-1.5 pr-3 text-left font-normal text-ink">
                {row.title}
              </th>
              {matrix.languages.map((language) => {
                const cell = CELL_ICON[row.cells[language] ?? "ok"];
                return (
                  <td key={language} className="px-2 py-1.5 text-center">
                    <UiIcon name={cell.icon} className={`text-ui ${cell.tone}`} />
                    <span className="sr-only">{t(cell.label)}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-meta text-ink-3">
        {(Object.keys(CELL_ICON) as SubtitleCell[]).map((cell) => (
          <span key={cell} className="inline-flex items-center gap-1">
            <UiIcon name={CELL_ICON[cell].icon} className={`text-meta ${CELL_ICON[cell].tone}`} />
            {t(CELL_ICON[cell].label)}
          </span>
        ))}
      </p>
    </div>
  );
}

function WantedWorkspace() {
  const [view, setView] = useState<"list" | "matrix">("list");
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const providerSettings = useSubtitleProviders();
  const summary = useQuery({
    queryKey: ["subtitle-sweep-summary"],
    queryFn: () => api<WantedSummary>("/subtitles/wanted"),
  });
  const targets = useQuery({
    queryKey: ["subtitle-targets"],
    queryFn: () => api<WantedTargetsResponse>("/subtitles/targets?limit=200"),
  });
  const [jobId, setJobId] = useState<string | null>(null);
  const sweep = useMutation({
    mutationFn: () => api<{ jobId: string }>("/subtitles/sweep", { method: "POST" }),
    onSuccess: ({ jobId: queuedJobId }) => setJobId(queuedJobId),
  });
  const canSweep = isAdmin && observe.isSuccess && !observe.data.observe;
  const needsProfile = targets.isSuccess && targets.data.noticeCode === "no_profile";
  const inventoryOnly = providerSettings.isSuccess &&
    !providerSettings.data.providers.some((provider) => provider.enabled && (provider.keyless || provider.credentialPresent));
  const busy = summary.isFetching || targets.isFetching;
  const errors = [summary.error, targets.error].filter(
    (error): error is Error => error instanceof Error
  );
  const refresh = () => {
    void Promise.all([summary.refetch(), targets.refetch()]);
  };

  return (
    <div className="space-y-4">
      <Panel
        title={t("subtitlesPage.wanted.title")}
        description={t("subtitlesPage.wanted.description")}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <SectionLabel>{t("subtitlesPage.recent")}</SectionLabel>
            {summary.isPending || summary.isFetching ? (
              <p role="status" className="mt-1 text-sm text-ink-3">
                {t("subtitlesPage.loading")}
              </p>
            ) : summary.data?.sweptAt ? (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                <span>{t("subtitlesPage.completed", { at: formatDateTime(summary.data.sweptAt) })}</span>
                <StateChip tone="info">{t("subtitlesPage.wantedCount", { count: summary.data.wantedTotal ?? "—" })}</StateChip>
                <StateChip tone="success">{t("subtitlesPage.placedCount", { count: summary.data.placed ?? "—" })}</StateChip>
                <span className="text-ink-3">
                  {t("subtitlesPage.providersCount", { count: summary.data.providersConfigured ?? "—" })}
                </span>
              </div>
            ) : summary.isSuccess ? (
              <p className="mt-1 text-sm text-ink-3">{t("subtitlesPage.noSweep")}</p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={busy} onClick={refresh}>
              {busy ? t("subtitlesPage.refreshing") : t("subtitlesPage.refresh")}
            </Button>
            <Button
              variant="primary"
              disabled={!canSweep || needsProfile || sweep.isPending}
              onClick={() => sweep.mutate()}
            >
              {sweep.isPending ? t("subtitlesPage.queueing") : t("subtitlesPage.sweep")}
            </Button>
          </div>
        </div>
        {observe.isError && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {t("subtitlesPage.modeError", { message: (observe.error as Error).message })}
          </p>
        )}
        {!canSweep && (
          <p className="mt-3 text-xs text-ink-3">
            {isAdmin
              ? t("subtitlesPage.needAdminOutsideObserve")
              : t("subtitlesPage.needAdmin")}
          </p>
        )}
        {inventoryOnly && (
          <div className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
            <p className="text-ink-2">{t("subtitlesPage.inventoryOnly")}</p>
            <Link to="/subtitles" hash="providers" className="font-medium text-accent underline underline-offset-2">
              {t("subtitlesPage.tab.providers")}
            </Link>
          </div>
        )}
        {sweep.error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {t("subtitlesPage.queueError", { message: (sweep.error as Error).message })}
          </p>
        )}
        {jobId && (
          <JobFeedback
            jobId={jobId}
            label={t("subtitlesPage.jobLabel")}
            refreshKey="subtitle-sweep-summary"
            secondRefreshKey="subtitle-targets"
          />
        )}
        <p className="mt-3 text-xs text-ink-3">
          {t("subtitlesPage.scope")}
        </p>
      </Panel>

      {errors.length > 0 ? (
        <div className="space-y-2 rounded-control border border-danger/40 bg-danger/10 p-3 text-sm">
          <p role="alert" className="text-danger">
            {t("subtitlesPage.loadError", { message: errors.map((error) => error.message).join(" · ") })}
          </p>
          <Button disabled={busy} onClick={refresh}>
            {busy ? t("subtitlesPage.retrying") : t("subtitlesPage.retry")}
          </Button>
        </div>
      ) : targets.isPending || targets.isFetching ? (
        <p role="status" className="text-sm text-ink-3">
          {t("subtitlesPage.loading")}
        </p>
      ) : targets.data?.targets.length ? (
        <Panel
          title={t("subtitlesPage.batch.title")}
          description={t("subtitlesPage.batch.description", {
            suffix: targets.data.profile
              ? ` · ${targets.data.profile.name}`
              : t("subtitlesPage.batch.readOnly"),
          })}
        >
          {/* VI058: the same targets as a title × language matrix */}
          <div role="group" aria-label={t("subtitlesPage.view.label")} className="mb-2 flex gap-1">
            {(["list", "matrix"] as const).map((value) => (
              <Button
                key={value}
                variant={view === value ? "primary" : "ghost"}
                aria-pressed={view === value}
                onClick={() => setView(value)}
              >
                {t(value === "list" ? "subtitlesPage.view.list" : "subtitlesPage.view.matrix")}
              </Button>
            ))}
          </div>
          {view === "matrix" ? (
            <SubtitleMatrixTable targets={targets.data.targets} />
          ) : (
          <ul className="divide-y divide-rule">
            {targets.data.targets.map((target) => (
              <li
                key={`${target.mediaFileAssetId}:${target.language}:${target.forced}:${target.hearingImpaired}`}
                className="flex min-w-0 flex-col gap-1 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
              >
                <div className="min-w-0">
                  <p className="break-words font-medium">
                    {target.mediaTitle || fileName(target.mediaPath)}
                  </p>
                  <p className="text-xs text-ink-3">
                    {t("subtitlesPage.target.detail", {
                      language: target.language,
                      forced: target.forced,
                      hi: target.hearingImpaired,
                    })}
                    {target.existingScore !== null
                      ? t("subtitlesPage.target.score", { score: target.existingScore })
                      : ""}
                  </p>
                  <p className="mt-1 text-xs text-ink-2">{target.reason}</p>
                </div>
                <span className="shrink-0 text-xs text-ink-3">
                  {t("subtitlesPage.target.range", { min: target.minScore, cutoff: target.cutoffScore })}
                </span>
              </li>
            ))}
          </ul>
          )}
        </Panel>
      ) : targets.isSuccess ? (
        <EmptyState
          title={t("subtitlesPage.empty.title")}
          description={subtitleNoticeText(targets.data.noticeCode) ?? t("subtitlesPage.empty.description")}
          action={
            subtitleNoticeNeedsProfile(targets.data.noticeCode) ? (
              <Link to="/subtitles" hash="profiles" className="inline-flex min-h-11 items-center cut-corner rounded-control bg-accent px-3 font-medium text-on-accent md:min-h-8">
                {t("subtitleNotice.createProfile")}
              </Link>
            ) : undefined
          }
        />
      ) : null}
    </div>
  );
}

export function SubtitlesPage() {
  // The router already points at the next page while this one is still on screen. Without its own
  // path check, the correction below would pull every departing visitor back to this page.
  const hash = useRouterState({
    select: ({ location }) => (location.pathname.replace(/\/+$/, "") === "/subtitles" ? location.hash : null),
  });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const activeTab = tabFromHash(hash ?? "");

  useEffect(() => {
    if (hash !== null && !TABS.some((tab) => tab.id === hash.replace(/^#/, "")))
      void navigate({ to: "/subtitles", hash: "wanted", replace: true });
  }, [hash, navigate]);

  function handleTabKeyDown(event: KeyboardEvent<HTMLAnchorElement>) {
    const currentIndex = TABS.findIndex((tab) => tab.id === activeTab);
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % TABS.length;
    if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = TABS[nextIndex]!;
    const link = event.currentTarget.parentElement?.querySelector<HTMLAnchorElement>(
      `[data-subtitle-tab="${next.id}"]`
    );
    link?.focus();
    void navigate({ to: "/subtitles", hash: next.id });
  }

  return (
    <div className="mx-auto min-w-0 max-w-[1600px] px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("subtitlesPage.eyebrow")}
        title={t("subtitlesPage.title")}
        subtitle={t("subtitlesPage.subtitle")}
      />
      <nav
        role="tablist"
        aria-label={t("subtitlesPage.title")}
        className="mt-3 flex min-w-0 flex-wrap gap-1 border-b border-rule"
      >
        {TABS.map((tab) => (
          <Link
            key={tab.id}
            to="/subtitles"
            hash={tab.id}
            role="tab"
            id={`subtitle-tab-${tab.id}`}
            data-subtitle-tab={tab.id}
            aria-selected={activeTab === tab.id}
            aria-controls={tab.id}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onKeyDown={handleTabKeyDown}
            className={`min-h-11 rounded-t-control border-b-2 px-3 py-2 text-left text-meta focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent md:min-h-9 ${activeTab === tab.id ? "border-accent text-ink" : "border-transparent text-ink-2 hover:text-ink"}`}
          >
            {t(tab.label)}
          </Link>
        ))}
      </nav>

      <section
        id="wanted"
        role="tabpanel"
        aria-labelledby="subtitle-tab-wanted"
        tabIndex={0}
        hidden={activeTab !== "wanted"}
        className="mt-4 min-w-0 space-y-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <WantedWorkspace />
      </section>
      <section
        id="providers"
        role="tabpanel"
        aria-labelledby="subtitle-tab-providers"
        tabIndex={0}
        hidden={activeTab !== "providers"}
        className="mt-4 min-w-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Panel
          title={t("subtitlesPage.providers.title")}
          description={t("subtitlesPage.providers.description")}
        >
          <div className="space-y-3">
            <div className="flex justify-end">
              <Button
                onClick={() => {
                  void queryClient.invalidateQueries({ queryKey: ["subtitles", "providers"] });
                  void queryClient.invalidateQueries({
                    queryKey: ["subtitle-translation-providers"],
                  });
                }}
              >
                {t("subtitlesPage.providers.refresh")}
              </Button>
            </div>
            <SubtitleProviders />
            <SubtitleTranslationProviders />
          </div>
        </Panel>
      </section>
      <section
        id="profiles"
        role="tabpanel"
        aria-labelledby="subtitle-tab-profiles"
        tabIndex={0}
        hidden={activeTab !== "profiles"}
        className="mt-4 min-w-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Panel
          title={t("subtitlesPage.tab.profiles")}
          description={t("subtitlesPage.profiles.description")}
        >
          <SubtitleDomainDefaults />
          <SubtitleProfiles />
        </Panel>
      </section>
      <section
        id="advanced"
        role="tabpanel"
        aria-labelledby="subtitle-tab-advanced"
        tabIndex={0}
        hidden={activeTab !== "advanced"}
        className="mt-4 min-w-0 space-y-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Panel
          title={t("subtitlesPage.advanced.title")}
          description={t("subtitlesPage.advanced.description")}
        >
          <SubtitleWorkbench />
        </Panel>
      </section>
    </div>
  );
}
