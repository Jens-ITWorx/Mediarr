import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { t, type MessageKey } from "../i18n/messages.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { api } from "../lib/api.js";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { StorageCleanupAdvice } from "./StorageCleanupAdvice.js";
import { StorageColdArchiveAdvice } from "./StorageColdArchiveAdvice.js";
import { formatBytes } from "../lib/format.js";
import {
  QUALITY_FAMILIES,
  bucketLabel,
  familyBuckets,
  growthColumns,
  monthLabel,
  readStorageInsights,
  yieldShare,
  type StorageInsights,
} from "../lib/storage-insights.js";
import { Button, QueryErrorState, SectionLabel, StateChip } from "./ui/index.js";

const DOMAIN_LABEL: Record<string, MessageKey> = {
  movie: "wanted.domain.movie",
  series: "wanted.domain.series",
  music: "wanted.domain.music",
  book: "wanted.domain.book",
  audiobook: "wanted.domain.audiobook",
  comic: "wanted.domain.comic",
  podcast: "wanted.domain.podcast",
  creator: "wanted.domain.creator",
  game: "wanted.domain.game",
};
const DOMAIN_COLOR: Record<string, string> = {
  movie: "bg-domain-movie",
  series: "bg-domain-episode",
  comic: "bg-domain-comic",
  podcast: "bg-domain-podcast",
  audiobook: "bg-domain-audiobook",
  music: "bg-chart-music",
  book: "bg-chart-book",
  creator: "bg-chart-creator",
  game: "bg-chart-game",
};
const domainName = (domain: string) => (DOMAIN_LABEL[domain] ? t(DOMAIN_LABEL[domain]!) : domain);
const percent = (share: number) => `${Math.round(share * 100)}%`;

export const STORAGE_INSIGHTS_KEY = ["insights", "storage"] as const;

/**
 * FE006 / FE052 / FE059 / FE060 / FE118 on Storage: where space goes and what it is worth. The scan
 * reads every indexed file, so it runs on request (not on every page view). Read-only: nothing here
 * moves, replaces or deletes a file.
 */
export function StorageInsightsPanel() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedStorageInsights key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedStorageInsights({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const [requested, setRequested] = useState(false);
  const insights = useQuery({
    queryKey: [...STORAGE_INSIGHTS_KEY, ...scope, "admin"],
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("storageInsights.invalid"));
      const result = readStorageInsights(await api<unknown>("/insights/storage", { signal }));
      signal.throwIfAborted();
      if (!current()) throw new Error(t("storageInsights.invalid"));
      return result;
    },
    enabled: requested,
    staleTime: 10 * 60_000,
    retry: false,
  });
  return (
    <section
      id="storage-insights"
      aria-labelledby="storage-insights-title"
      className="mt-3 min-w-0 scroll-mt-6 rounded-panel border border-rule bg-raised p-3"
    >
      <div id="storage-insights-title">
        <SectionLabel
          trailing={
            insights.data ? (
              <Button variant="ghost" onClick={() => void insights.refetch()} disabled={insights.isFetching}>
                {t("storageInsights.refresh")}
              </Button>
            ) : undefined
          }
        >
          {t("storageInsights.title")}
        </SectionLabel>
      </div>
      <p className="text-ui text-ink-3">{t("storageInsights.intro")}</p>
      {!requested ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={() => setRequested(true)}>
            {t("storageInsights.load")}
          </Button>
        </div>
      ) : insights.isPending ? (
        <p className="py-3 text-ui text-ink-3" role="status">
          {t("storageInsights.loading")}
        </p>
      ) : insights.isError ? (
        <QueryErrorState error={insights.error} onRetry={() => void insights.refetch()} />
      ) : (
        <InsightBody data={insights.data} />
      )}
      <StorageCleanupAdvice />
      <StorageColdArchiveAdvice />
    </section>
  );
}

function InsightBody({ data }: { data: StorageInsights }) {
  return (
    <div className="mt-3 grid min-w-0 gap-4 xl:grid-cols-2">
      {!data.playEvidence && (
        <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui xl:col-span-2" role="note">
          {t("storageInsights.noPlayEvidence")}
        </p>
      )}
      <LargestUnwatched rows={data.largestUnwatched} />
      <Yields rows={data.yields} />
      <Growth growth={data.growth} />
      <Quality quality={data.quality} />
      <Hardlinks hardlinks={data.hardlinks} />
    </div>
  );
}

function Block({ id, heading, hint, children }: { id: string; heading: string; hint: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="min-w-0">
      <h4 id={id} className="text-ui font-medium">
        {heading}
      </h4>
      <p className="mt-0.5 text-meta text-ink-3">{hint}</p>
      <div className="mt-2">{children}</div>
    </section>
  );
}

/** FE006 */
function LargestUnwatched({ rows }: { rows: StorageInsights["largestUnwatched"] }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, 10);
  const chip = (watch: StorageInsights["largestUnwatched"][number]["watch"]) =>
    watch === "unwatched" ? (
      <StateChip tone="warning">{t("storageInsights.watch.unwatched")}</StateChip>
    ) : watch === "partial" ? (
      <StateChip tone="info">{t("storageInsights.watch.partial")}</StateChip>
    ) : (
      <StateChip tone="neutral">{t("storageInsights.watch.unknown")}</StateChip>
    );
  return (
    <Block id="si-largest" heading={t("storageInsights.largest.title")} hint={t("storageInsights.largest.hint")}>
      {rows.length === 0 ? (
        <p className="text-ui text-ink-3">{t("storageInsights.largest.empty")}</p>
      ) : (
        <>
          <ol className="divide-y divide-rule">
            {shown.map((row) => (
              <li key={`${row.kind}:${row.id}`} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-1.5">
                <span className="min-w-0 flex-1">
                  <Link to={row.href} className="text-ink hover:underline">
                    {row.title}
                  </Link>
                  <span className="ml-2 text-meta text-ink-3">{domainName(row.kind)}</span>
                </span>
                <span className="flex items-center gap-2">
                  {chip(row.watch)}
                  <span className="text-ui tabular-nums">{formatBytes(row.bytes)}</span>
                </span>
              </li>
            ))}
          </ol>
          {rows.length > 10 && (
            <Button variant="ghost" className="mt-1" onClick={() => setAll((value) => !value)} aria-expanded={all}>
              {all ? t("storageInsights.showFewer") : t("storageInsights.showAll", { count: rows.length })}
            </Button>
          )}
          <p className="mt-1 text-meta text-ink-3">{t("storageInsights.largest.noDelete")}</p>
        </>
      )}
    </Block>
  );
}

/** FE052 */
function Yields({ rows }: { rows: StorageInsights["yields"] }) {
  return (
    <Block id="si-yield" heading={t("storageInsights.yield.title")} hint={t("storageInsights.yield.hint")}>
      {rows.length === 0 ? (
        <p className="text-ui text-ink-3">{t("storageInsights.yield.empty")}</p>
      ) : (
        <ul className="divide-y divide-rule">
          {rows.map((row) => {
            const share = yieldShare(row);
            return (
              <li key={row.domain} className="grid gap-0.5 py-1.5">
                <span className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-ui font-medium">{domainName(row.domain)}</span>
                  <span className="text-ui tabular-nums">
                    {share === null ? t("storageInsights.yield.unknown") : t("storageInsights.yield.share", { share: percent(share) })}
                  </span>
                </span>
                <span className="text-meta text-ink-3">
                  {t("storageInsights.yield.detail", {
                    files: row.files,
                    total: formatBytes(row.bytes),
                    unplayed: formatBytes(Math.max(0, row.unplayedBytes)),
                    unknown: formatBytes(row.unknownBytes),
                  })}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Block>
  );
}

/** FE060 */
function Growth({ growth }: { growth: StorageInsights["growth"] }) {
  const { domains, columns, max, yearTotal } = growthColumns(growth);
  const locale = intlLocale(readUiLocale());
  return (
    <Block id="si-growth" heading={t("storageInsights.growth.title")} hint={t("storageInsights.growth.hint")}>
      {yearTotal === 0 ? (
        <p className="text-ui text-ink-3">{t("storageInsights.growth.empty")}</p>
      ) : (
        <figure className="grid gap-2">
          <figcaption className="text-meta text-ink-2">
            {t("storageInsights.growth.total", { total: formatBytes(yearTotal) })}
          </figcaption>
          <div aria-hidden="true" className="flex h-32 items-end gap-1">
            {columns.map((column) => (
              <div key={column.month} className="flex h-full min-w-0 flex-1 flex-col justify-end">
                {column.parts
                  .filter((part) => part.bytes > 0)
                  .map((part) => (
                    <span
                      key={part.domain}
                      className={`block w-full ${DOMAIN_COLOR[part.domain] ?? "bg-ink-3"}`}
                      style={{ height: `${max > 0 ? (part.bytes / max) * 100 : 0}%` }}
                    />
                  ))}
              </div>
            ))}
          </div>
          <div aria-hidden="true" className="flex gap-1">
            {columns.map((column) => (
              <span key={column.month} className="min-w-0 flex-1 truncate text-center text-meta text-ink-3">
                {monthLabel(column.month, locale)}
              </span>
            ))}
          </div>
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-meta text-ink-2">
            {domains.map((domain) => (
              <li key={domain} className="flex items-center gap-1.5">
                <span aria-hidden="true" className={`inline-block size-2.5 rounded-sm ${DOMAIN_COLOR[domain] ?? "bg-ink-3"}`} />
                {domainName(domain)}
              </li>
            ))}
          </ul>
          <details className="min-w-0 text-meta">
            <summary className="cursor-pointer rounded-control py-1 text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
              {t("storageInsights.growth.monthlyBreakdown")}
            </summary>
            <div className="overflow-x-auto rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" role="region" aria-label={t("storageInsights.growth.monthlyBreakdown")} tabIndex={0}>
              <table className="w-full whitespace-nowrap text-left tabular-nums">
                <thead>
                  <tr>
                    <th scope="col" className="p-2">{t("storageInsights.growth.month")}</th>
                    <th scope="col" className="p-2 text-right">{t("storageInsights.growth.monthTotal")}</th>
                    {domains.map((domain) => (
                      <th key={domain} scope="col" className="p-2 text-right">{domainName(domain)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {columns.map((column) => (
                    <tr key={column.month} className="border-t border-rule">
                      <th scope="row" className="p-2 font-normal">{monthLabel(column.month, locale)}</th>
                      <td className="p-2 text-right font-medium">{formatBytes(column.total)}</td>
                      {column.parts.map((part) => (
                        <td key={part.domain} className="p-2 text-right">{formatBytes(part.bytes)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <p className="text-meta text-ink-3">{t("storageInsights.growth.caveat")}</p>
        </figure>
      )}
    </Block>
  );
}

/** FE059 */
function Quality({ quality }: { quality: StorageInsights["quality"] }) {
  const familyTitle: Record<(typeof QUALITY_FAMILIES)[number], MessageKey> = {
    resolution: "storageInsights.quality.resolution",
    hdr: "storageInsights.quality.hdr",
    codec: "storageInsights.quality.codec",
    audio: "storageInsights.quality.audio",
  };
  return (
    <Block id="si-quality" heading={t("storageInsights.quality.title")} hint={t("storageInsights.quality.hint")}>
      {quality.length === 0 ? (
        <p className="text-ui text-ink-3">{t("storageInsights.quality.empty")}</p>
      ) : (
        <div className="grid gap-3">
          {quality.map((entry) => (
            <section key={entry.domain} aria-labelledby={`si-quality-${entry.domain}`} className="grid gap-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h5 id={`si-quality-${entry.domain}`} className="text-ui font-medium">
                  {domainName(entry.domain)}
                </h5>
                <Link
                  to={entry.domain === "movie" ? "/movies" : "/series"}
                  search={{ upgrade: true } as never}
                  className="text-meta text-accent hover:underline"
                >
                  {t(entry.domain === "movie" ? "storageInsights.quality.upgradeMovies" : "storageInsights.quality.upgradeSeries")}
                </Link>
              </div>
              <p className="text-meta text-ink-3">
                {t("storageInsights.quality.analysed", { analysed: entry.analysed, files: entry.files })}
              </p>
              <dl className="grid gap-2 sm:grid-cols-2">
                {QUALITY_FAMILIES.map((family) => (
                  <div key={family} className="min-w-0">
                    <dt className="text-meta font-medium text-ink-2">{t(familyTitle[family])}</dt>
                    <dd>
                      <ul className="grid gap-1">
                        {familyBuckets(entry, family).map((bucket) => (
                          <li key={bucket.label} className="grid gap-0.5">
                            <span className="flex justify-between gap-2 text-meta">
                              <span>{bucketLabel(family, bucket.label)}</span>
                              <span className="tabular-nums text-ink-3">
                                {bucket.files} · {percent(bucket.share)}
                              </span>
                            </span>
                            <span aria-hidden="true" className="block h-1.5 w-full overflow-hidden rounded-control bg-interactive">
                              <span className="block h-full bg-accent" style={{ width: `${Math.round(bucket.share * 100)}%` }} />
                            </span>
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      )}
    </Block>
  );
}

/** FE118 */
function Hardlinks({ hardlinks }: { hardlinks: StorageInsights["hardlinks"] }) {
  return (
    <Block id="si-hardlinks" heading={t("storageInsights.links.title")} hint={t("storageInsights.links.hint")}>
      <dl className="grid grid-cols-2 gap-2">
        <div>
          <dt className="text-meta text-ink-3">{t("storageInsights.links.saved")}</dt>
          <dd className="text-ui font-medium tabular-nums">{formatBytes(hardlinks.savedBytes)}</dd>
          <dd className="text-meta text-ink-3">{t("storageInsights.links.linkedFiles", { count: hardlinks.linkedFiles })}</dd>
        </div>
        <div>
          <dt className="text-meta text-ink-3">{t("storageInsights.links.wasted")}</dt>
          <dd className="text-ui font-medium tabular-nums">{formatBytes(hardlinks.copiesWastedBytes)}</dd>
          <dd className="text-meta text-ink-3">{t("storageInsights.links.copyGroups", { count: hardlinks.copies.length })}</dd>
        </div>
      </dl>
      {hardlinks.copies.length > 0 && (
        <ul className="mt-2 divide-y divide-rule">
          {hardlinks.copies.slice(0, 10).map((group) => (
            <li key={group.paths.join("|")} className="grid gap-0.5 py-1.5">
              <span className="text-meta text-ink-2">
                {t("storageInsights.links.copyRow", { size: formatBytes(group.bytes), wasted: formatBytes(group.wastedBytes) })}
              </span>
              {group.paths.map((path) => (
                <span key={path} className="break-all text-meta text-ink-3">
                  {path}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-meta text-ink-3">{t("storageInsights.links.caveat")}</p>
      {hardlinks.unmeasuredFiles > 0 && (
        <p className="mt-1 text-meta text-ink-3">{t("storageInsights.links.unmeasured", { count: hardlinks.unmeasuredFiles })}</p>
      )}
    </Block>
  );
}
