import { useState, type FormEvent } from "react";
import { formatDate } from "../lib/format.js";
import { isNewIssue } from "../lib/periodical-new.js";
import { publicationCadence } from "../lib/periodical-rhythm.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { LIST_STALE_TIME_MS } from "../lib/library-list.js";
import { periodicalCreationRetention } from "../lib/periodical-retention.js";
import {
  Button,
  EmptyState,
  FormField,
  PageHeader,
  Panel,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";

/**
 * Periodicals (master TODO 358): subscribe to a magazine or newsletter feed whose items carry a
 * PDF, EPUB or CBZ file, choose how much history to fetch and how many issues to keep, then follow
 * each publication's issues on its own page.
 */
interface Publication {
  identityId: string;
  title: string;
  publisher: string | null;
  monitored: boolean;
  formats: string[];
  retentionKeepLatest: number | null;
  issues: number;
  downloaded: number;
  wanted: number;
  /** OM107 — optional for older servers. */
  latestIssue?: { title: string; publishedAt: string | null; downloaded: boolean } | null;
  /** OM112 — optional for older servers. */
  recentIssueDates?: string[];
}
interface Preview {
  meta: { title: string; publisher: string | null; description: string | null };
  issues: number;
  byFormat: Record<string, number>;
  newest: { title: string; publishedAt: string | null; format: string | null }[];
}

export function PeriodicalsPage() {
  const qc = useQueryClient();
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const publications = useQuery({
    queryKey: ["periodicals"],
    queryFn: ({ signal }) => api<{ publications: Publication[] }>("/periodicals", { signal }),
    staleTime: LIST_STALE_TIME_MS,
  });
  const [feedUrl, setFeedUrl] = useState("");
  const [backfill, setBackfill] = useState<"none" | "newest" | "all">("newest");
  const [newest, setNewest] = useState("12");
  const [keep, setKeep] = useState("");
  const [retentionMode, setRetentionMode] = useState<"recycle" | "archive">("recycle");
  const [archiveHandoffId, setArchiveHandoffId] = useState<string | null>(null);
  const preview = useMutation({
    mutationFn: (url: string) =>
      api<Preview>("/periodicals/preview", {
        method: "POST",
        body: JSON.stringify({ feedUrl: url }),
      }),
  });
  const subscribe = useMutation({
    onMutate: () => retentionMode,
    mutationFn: () =>
      api<{ publicationId: string }>("/periodicals", {
        method: "POST",
        body: JSON.stringify({
          feedUrl: feedUrl.trim(),
          backfill,
          ...(backfill === "newest" ? { backfillNewest: Number(newest) || 12 } : {}),
          ...periodicalCreationRetention(retentionMode, keep),
        }),
      }),
    onSuccess: async (result, _variables, requestedMode) => {
      setArchiveHandoffId(requestedMode === "archive" ? result.publicationId : null);
      setFeedUrl("");
      preview.reset();
      await qc.invalidateQueries({ queryKey: ["periodicals"] });
    },
  });
  const validKeep = keep.trim() === "" || /^\d{1,5}$/.test(keep.trim());
  const onPreview = (event: FormEvent) => {
    event.preventDefault();
    if (feedUrl.trim()) preview.mutate(feedUrl.trim());
  };

  return (
    <div className="mx-auto max-w-[1600px] space-y-6 px-3 pb-12 md:px-4">
      <PageHeader
        title={t("nav.periodicals")}
        subtitle={t("periodicalsPage.magazinesAndNewslettersDeliveredAs")}
      />
      {admin && (
        <Panel
          title={t("periodicalsPage.subscribeToAPublication")}
          description={t("periodicalsPage.pasteTheRssOrAtom")}
        >
          <form className="flex flex-wrap items-end gap-3" onSubmit={onPreview}>
            <FormField label={t("periodicalsPage.feedUrl")} htmlFor="periodical-feed">
              <TextInput
                id="periodical-feed"
                className="w-80 max-w-full"
                type="url"
                disabled={subscribe.isPending}
                value={feedUrl}
                onChange={(event) => {
                  setFeedUrl(event.target.value);
                  preview.reset();
                }}
                placeholder="https://example.org/issues.rss"
              />
            </FormField>
            <Button type="submit" disabled={!feedUrl.trim() || preview.isPending || subscribe.isPending}>
              {preview.isPending ? t("periodicalsPage.readingFeed") : t("periodicalsPage.previewFeed")}
            </Button>
          </form>
          {preview.isError && (
            <p role="alert" className="mt-2 text-ui text-danger">
              {preview.error.message}
            </p>
          )}
          {preview.data && (
            <div className="mt-3 space-y-3 text-ui">
              <p>
                <span className="font-medium">{preview.data.meta.title}</span>
                {(Boolean(preview.data.issues === 1) ? t("periodicalsPage.issuePdfEpubCbzOther", { value: preview.data.meta.publisher ? ` · ${preview.data.meta.publisher}` : "", issues: preview.data.issues, pdf: preview.data.byFormat.pdf ?? 0, epub: preview.data.byFormat.epub ?? 0, cbz: preview.data.byFormat.cbz ?? 0, other: preview.data.byFormat.other ?? 0 }) : t("periodicalsPage.issuesPdfEpubCbzOther", { value: preview.data.meta.publisher ? ` · ${preview.data.meta.publisher}` : "", issues: preview.data.issues, pdf: preview.data.byFormat.pdf ?? 0, epub: preview.data.byFormat.epub ?? 0, cbz: preview.data.byFormat.cbz ?? 0, other: preview.data.byFormat.other ?? 0 }))}</p>
              <div className="flex flex-wrap items-end gap-3">
                <FormField label={t("periodicalsPage.historyToFetch")} htmlFor="periodical-backfill">
                  <SelectInput
                    id="periodical-backfill"
                    value={backfill}
                    disabled={subscribe.isPending}
                    onChange={(event) => setBackfill(event.target.value as typeof backfill)}
                  >
                    <option value="none">{t("periodicalsPage.onlyNewIssues")}</option>
                    <option value="newest">{t("periodicalsPage.theNewestIssues")}</option>
                    <option value="all">{t("periodicalsPage.everyIssueInTheFeed")}</option>
                  </SelectInput>
                </FormField>
                {backfill === "newest" && (
                  <FormField label={t("periodicalsPage.howMany")} htmlFor="periodical-newest">
                    <TextInput
                      id="periodical-newest"
                      className="w-20"
                      inputMode="numeric"
                      value={newest}
                      disabled={subscribe.isPending}
                      onChange={(event) => setNewest(event.target.value)}
                    />
                  </FormField>
                )}
                <FormField label={t("periodicalRetention.creationChoice")} htmlFor="periodical-retention-mode">
                  <SelectInput id="periodical-retention-mode" value={retentionMode} disabled={subscribe.isPending} onChange={event => setRetentionMode(event.target.value === "archive" ? "archive" : "recycle")}><option value="recycle">{t("periodicalRetention.creationRemove")}</option><option value="archive">{t("periodicalRetention.creationArchive")}</option></SelectInput>
                </FormField>
                <FormField label={t("periodicalsPage.keepNewestBlankAll")} htmlFor="periodical-keep">
                  <TextInput
                    id="periodical-keep"
                    className="w-24"
                    inputMode="numeric"
                    value={keep}
                    disabled={retentionMode === "archive" || subscribe.isPending}
                    onChange={(event) => setKeep(event.target.value)}
                  />
                </FormField>
                <Button
                  disabled={retentionMode !== "archive" && !validKeep || subscribe.isPending}
                  onClick={() => subscribe.mutate()}
                >
                  {subscribe.isPending ? t("periodicalsPage.subscribing") : t("periodicalsPage.subscribe")}
                </Button>
              </div>
              {retentionMode === "archive" && <p className="text-meta text-ink-3">{t("periodicalRetention.creationHint")}</p>}
              {retentionMode !== "archive" && !validKeep && <p className="text-danger">{t("periodicalsPage.keepNewestIsAWhole")}</p>}
              {subscribe.isError && (
                <p role="alert" className="text-danger">
                  {subscribe.error.message}
                </p>
              )}
            </div>
          )}
          {archiveHandoffId && <p role="status" className="mt-3 text-ui">{t("periodicalRetention.creationPending")} <Link to="/periodicals/$id" params={{ id: archiveHandoffId }} hash="periodical-retention-archive" className="text-accent underline">{t("periodicalRetention.creationContinue")}</Link></p>}
        </Panel>
      )}
      {publications.isError ? (
        <p role="alert" className="text-ui text-danger">{t("periodicalsPage.couldNotLoadPublications", { message: publications.error.message })}
        </p>
      ) : publications.isSuccess && publications.data.publications.length === 0 ? (
        <EmptyState
          title={t("periodicalsPage.noPublicationsYet")}
          description={`${t("periodicalsPage.emptyExplain")} ${t("periodicalsPage.subscribeToAPublicationFeed")}`}
          action={
            admin ? (
              <Button variant="primary" onClick={() => document.getElementById("periodical-feed")?.focus()}>
                {t("periodicalsPage.emptyAction")}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {(publications.data?.publications ?? []).map((row) => (
            <li key={row.identityId} className="flex flex-wrap items-center gap-3 py-3">
              <Link
                to="/periodicals/$id"
                params={{ id: row.identityId }}
                className="min-w-0 flex-1 font-medium text-ink underline-offset-2 hover:underline"
              >
                {row.title}
              </Link>
              {(() => {
                const cadence = publicationCadence(row.recentIssueDates);
                return cadence ? (
                  <span className="text-meta text-ink-2">{t(`periodicalDetailPage.cadence.${cadence}`)}</span>
                ) : null;
              })()}
              {row.latestIssue ? (
                <span className="flex min-w-0 items-center gap-2 text-meta text-ink-2">
                  {isNewIssue(row.latestIssue.publishedAt) ? (
                    <StateChip tone="info">{t("periodicalsPage.new")}</StateChip>
                  ) : null}
                  <span className="truncate">
                    {t("periodicalsPage.latestIssue", {
                      title: row.latestIssue.title,
                      date: row.latestIssue.publishedAt ? formatDate(row.latestIssue.publishedAt) : "—",
                    })}
                  </span>
                </span>
              ) : null}
              <span className="text-meta text-ink-3">
                {t("periodicalsPage.ofIssuesDownloaded", { downloaded: row.downloaded, issues: row.issues, value: row.retentionKeepLatest ? t("residual.keeps_newest_value0_8dd7d9", { value0: row.retentionKeepLatest }) : "" })}
              </span>
              {row.wanted > 0 ? (
                <StateChip tone="wanted">{t("periodicalsPage.wanted", { wanted: row.wanted })}</StateChip>
              ) : row.monitored ? (
                <StateChip tone="success">{t("library.state.monitored")}</StateChip>
              ) : (
                <StateChip tone="neutral">{t("library.state.unmonitored")}</StateChip>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
