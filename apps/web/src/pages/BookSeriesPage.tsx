import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import {
  bookSeriesGroups,
  knownMissingFormats,
  type BookSeriesAuthor,
  type BookSeriesWork,
  type BookSeriesGroup,
} from "../lib/book-series.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { StateChip } from "../components/ui/index.js";
import { t } from "../i18n/messages.js";
import { BookSeriesFollow } from "../components/BookSeriesFollow.js";
import { formatPositions, seriesCoverage, type SeriesCoverage } from "../lib/book-omnibus.js";

function WorkFormats({ work }: { work: BookSeriesWork }) {
  return !work.formats.length ? (
    <span className="text-meta text-ink-3">{t("bookSeries.formatUnknown")}</span>
  ) : (
    <div className="flex flex-wrap gap-2">
      {work.formats.map((item, index) => (
        <StateChip
          key={`${item.format}:${item.editionId ?? "work"}:${index}`}
          tone={
            item.state === "fulfilled" ? "success" : item.state === "wanted" ? "warning" : "neutral"
          }
        >
          {item.format.toUpperCase()} ·{" "}
          {t(item.state === "fulfilled" ? "bookSeries.stateFulfilled" : "bookSeries.stateWanted")} ·{" "}
          {t(item.requirement === "required" ? "bookSeries.required" : "bookSeries.optional")} ·{" "}
          {item.monitored ? t("bookSeries.monitored") : t("bookSeries.paused")}
        </StateChip>
      ))}
    </div>
  );
}
function WorkCoverage({ work }: { work: BookSeriesWork }) {
  const missing = knownMissingFormats(work);
  return (
    <span className="text-ui">
      {!work.formats.some((item) => item.requirement === "required")
        ? t("bookSeries.completenessUnknown")
        : missing.length
          ? t("bookSeries.missingKnown", { formats: missing.join(", ") })
          : t("bookSeries.noKnownMissing")}
    </span>
  );
}
/** OM041: the parts an omnibus contains, or the omnibus that also holds this volume. */
function WorkOmnibus({ work, coverage }: { work: BookSeriesWork; coverage: SeriesCoverage }) {
  const range = coverage.ranges.get(work.identityId);
  const holders = coverage.coveredBy.get(work.identityId);
  if (range) return <p className="mt-1 text-meta text-ink-2">{t("bookOmnibus.contains", { from: range.from, to: range.to })}</p>;
  if (holders?.length)
    return <p className="mt-1 text-meta text-ink-3">{t("bookOmnibus.alsoIn", { titles: holders.map((h) => h.title).join(", ") })}</p>;
  return null;
}

function CoverageLine({ coverage }: { coverage: SeriesCoverage }) {
  if (coverage.positions.length === 0) return null;
  return (
    <span className="text-meta text-ink-2">
      {t("bookOmnibus.present", { positions: formatPositions(coverage.positions) })}
      {coverage.viaOmnibus.length > 0 ? ` ${t("bookOmnibus.viaOmnibus", { count: coverage.viaOmnibus.length })}` : ""}
    </span>
  );
}

function WorkAction({ work, group }: { work: BookSeriesWork; group: BookSeriesGroup }) {
  return !work.formats.some((item) => item.requirement === "required") ? (
    <Link
      to="/books/$id"
      params={{ id: work.identityId }}
      className="text-ui text-accent underline"
    >
      {t("bookSeries.reviewFormats")}
    </Link>
  ) : (
    <BookSeriesFollow
      work={work}
      authorId={group.authorId}
      authorMonitored={group.authorMonitored}
    />
  );
}

export function BookSeriesPage() {
  const session = useSession(),
    qc = useQueryClient();
  const scope = mixedReadScope(session.data);
  const role = session.data?.user.role;
  const isCurrentScope = () =>
    Boolean(
      scope &&
      isCurrentMixedReadScope(qc, scope) &&
      qc.getQueryState(["session"])?.status === "success" &&
      qc.getQueryData<typeof session.data>(["session"])?.user?.role === role
    );
  const ready = session.isSuccess && scope !== null && role !== undefined;
  const key = [
    "books",
    "authors",
    scope?.[0] ?? "unavailable",
    scope?.[1] ?? "unavailable",
    role ?? "unavailable",
  ] as const;
  const books = useQuery({
    queryKey: key,
    enabled: ready,
    queryFn: async ({ signal }) => {
      if (!scope || !isCurrentScope()) throw new Error(t("videoLibrary.scopeChanged"));
      const result = await api<{ authors: BookSeriesAuthor[] }>("/books/authors", { signal });
      if (signal.aborted || !isCurrentScope()) throw new Error(t("videoLibrary.scopeChanged"));
      return result;
    },
    retry: false,
  });
  const current = ready && scope && isCurrentScope() && books.isSuccess && !books.isFetching;
  const groups = current ? bookSeriesGroups(books.data.authors) : [];
  const coverages = new Map(groups.map((group) => [group.key, seriesCoverage(group.works)]));
  const coverageOf = (group: BookSeriesGroup) => coverages.get(group.key) ?? seriesCoverage(group.works);
  const renderCards = () => (
    <div className="grid gap-8 border-t border-rule p-4 sm:p-6">
      {groups.map((group) => (
        <section key={group.key} className="grid min-w-0 gap-4">
          <header className="flex flex-wrap items-center gap-5 rounded-panel border border-rule bg-raised p-5 sm:p-6">
            <img
              src="/design/crop-13-book-series.webp"
              alt=""
              width={84}
              height={91}
              className="h-auto w-20 shrink-0 rounded-control"
            />
            <div className="min-w-0 flex-1">
              <h2 className="break-words text-stat font-semibold">{group.name}</h2>
              <p className="mt-2 text-ui text-ink-3">
                {group.authorName} · {group.works.length} {t("bookSeries.recordedWorks")} ·{" "}
                {t("bookSeries.membershipUnknown")}
              </p>
              <p className="mt-1">
                <CoverageLine coverage={coverageOf(group)} />
              </p>
            </div>
          </header>
          <ol className="grid gap-4">
            {group.works.map((work) => (
              <li
                data-library-id={work.identityId}
                key={work.identityId}
                className="grid min-w-0 gap-6 rounded-panel border border-rule bg-raised p-5 sm:p-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1.15fr)_minmax(0,1fr)_minmax(0,1.1fr)]"
              >
                <div className="flex min-w-0 items-start gap-4">
                  <span
                    aria-label={t("bookSeries.position")}
                    className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-interactive px-2 text-title font-medium"
                  >
                    {work.seriesPosition ?? "—"}
                  </span>
                  <div className="min-w-0">
                    <Link
                      to="/books/$id"
                      params={{ id: work.identityId }}
                      className="break-words text-title font-semibold underline"
                    >
                      {work.title}
                    </Link>
                    {work.year !== null ? (
                      <p className="mt-2 text-ui text-ink-3">{work.year}</p>
                    ) : null}
                    <WorkOmnibus work={work} coverage={coverageOf(group)} />
                  </div>
                </div>
                <div className="min-w-0 lg:border-l lg:border-rule lg:pl-5">
                  <h3 className="mb-3 text-label font-medium uppercase text-ink-3">
                    {t("bookSeries.formats")}
                  </h3>
                  <WorkFormats work={work} />
                </div>
                <div className="min-w-0 lg:border-l lg:border-rule lg:pl-5">
                  <h3 className="mb-3 text-label font-medium uppercase text-ink-3">
                    {t("bookSeries.coverage")}
                  </h3>
                  <WorkCoverage work={work} />
                </div>
                <div className="min-w-0 lg:border-l lg:border-rule lg:pl-5">
                  <h3 className="mb-3 text-label font-medium uppercase text-ink-3">
                    {t("bookSeries.action")}
                  </h3>
                  <WorkAction work={work} group={group} />
                </div>
              </li>
            ))}
          </ol>
          <p className="text-ui text-ink-3">
            {t("bookSeries.addExpectedWorksHint")}{" "}
            <Link to="/books" className="text-accent underline">
              {t("bookSeries.booksLibrary")}
            </Link>
          </p>
        </section>
      ))}
    </div>
  );
  const renderSeries = () => (
    <div className="grid gap-5 border-t border-rule p-3">
      {groups.map((group) => (
        <section
          key={group.key}
          className="min-w-0 overflow-hidden rounded-panel border border-rule"
        >
          <header className="flex flex-wrap items-baseline gap-2 border-b border-rule bg-raised p-3">
            <h2 className="break-words text-heading font-semibold">{group.name}</h2>
            <span className="text-meta text-ink-3">
              {group.authorName} · {group.works.length} {t("bookSeries.recordedWorks")}
            </span>
            <span className="text-meta text-ink-3">{t("bookSeries.membershipUnknown")}</span>
            <CoverageLine coverage={coverageOf(group)} />
          </header>
          <LibraryTable minWidth={720}>
            <thead>
              <tr className="border-b border-rule text-left text-label uppercase text-ink-3">
                {(["position", "work", "formats", "coverage", "action"] as const).map((key) => (
                  <th key={key} className="p-3">
                    {t(`bookSeries.${key}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {group.works.map((work) => (
                <tr
                  data-library-id={work.identityId}
                  key={work.identityId}
                  className="border-b border-rule"
                >
                  <td className="p-3 text-meta">
                    {work.seriesPosition ?? t("bookSeries.positionUnknown")}
                  </td>
                  <td className="p-3">
                    <Link to="/books/$id" params={{ id: work.identityId }} className="underline">
                      {work.title}
                    </Link>
                    {work.year !== null ? (
                      <p className="mt-1 text-meta text-ink-3">{work.year}</p>
                    ) : null}
                    <WorkOmnibus work={work} coverage={coverageOf(group)} />
                  </td>
                  <td className="p-3">
                    <WorkFormats work={work} />
                  </td>
                  <td className="p-3">
                    <WorkCoverage work={work} />
                  </td>
                  <td className="p-3">
                    <WorkAction work={work} group={group} />
                  </td>
                </tr>
              ))}
            </tbody>
          </LibraryTable>
          <p className="border-t border-rule p-3 text-meta text-ink-3">
            {t("bookSeries.addExpectedWorksHint")}{" "}
            <Link to="/books" className="text-accent underline">
              {t("bookSeries.booksLibrary")}
            </Link>
          </p>
        </section>
      ))}
    </div>
  );
  return (
    <MediaLibraryStack
      title={t("bookSeries.title")}
      subtitle={t("bookSeries.subtitle")}
      storageKey="mediarr.books.series"
      query={books}
      count={current ? groups.length : undefined}
      isEmpty={() => current && groups.length === 0}
      emptyText={t("bookSeries.empty")}
      actions={
        <Link to="/books" className="text-meta text-accent underline">
          {t("bookSeries.booksLibrary")}
        </Link>
      }
      toolbar={null}
      renderTable={() =>
        current ? (
          renderSeries()
        ) : (
          <p role="status" className="p-4 text-ui">
            {t("common.loading")}
          </p>
        )
      }
      renderGrid={() =>
        current ? (
          renderCards()
        ) : (
          <p role="status" className="p-4 text-ui">
            {t("common.loading")}
          </p>
        )
      }
    />
  );
}
