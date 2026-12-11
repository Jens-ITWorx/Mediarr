import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  alsoKnownAsLine,
  ownershipLabel,
  ownershipTone,
  ownershipTotals,
  type AuthorOverview,
  type AuthorOverviewWork,
} from "../lib/book-author-overview.js";
import { BookSeriesFollow } from "../components/BookSeriesFollow.js";
import { CreatorFollowPanel } from "../components/CreatorFollowPanel.js";
import { LibraryTable } from "../components/LibraryTable.js";
import {
  Breadcrumb,
  Button,
  EmptyState,
  PageHeader,
  QueryErrorState,
  SelectInput,
  StateChip,
} from "../components/ui/index.js";
import { t } from "../i18n/messages.js";

function FollowCell({ work }: { work: AuthorOverviewWork }) {
  if (!work.formats.some((item) => item.requirement === "required"))
    return (
      <Link
        to="/books/$id"
        params={{ id: work.identityId }}
        className="text-ui text-accent underline"
      >
        {t("authorOverview.reviewFormats")}
      </Link>
    );
  return (
    <BookSeriesFollow
      work={work}
      authorId={work.publishedAsId}
      authorMonitored={work.publishedAsMonitored}
    />
  );
}

/** OM036 + OM038: one author's works with ownership per format, pseudonyms included. */
export function BookAuthorPage() {
  const { id } = useParams({ from: "/books/authors/$id" });
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const [candidate, setCandidate] = useState("");
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const overview = useQuery({
    queryKey: ["books", "author-overview", id],
    queryFn: ({ signal }) =>
      api<AuthorOverview>(`/books/authors/${encodeURIComponent(id)}/overview`, { signal }),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["books"] });
  const fail = (error: unknown) =>
    setNotice({
      tone: "danger",
      text: t("authorOverview.failed", {
        message: error instanceof Error ? error.message : String(error),
      }),
    });
  const link = useMutation({
    mutationFn: (pseudonymId: string) =>
      api(`/books/authors/${encodeURIComponent(overview.data!.author.identityId)}/pseudonyms`, {
        method: "POST",
        body: JSON.stringify({ pseudonymId }),
      }),
    onSuccess: () => {
      setCandidate("");
      setNotice({ tone: "info", text: t("authorOverview.linked") });
      refresh();
    },
    onError: fail,
  });
  const unlink = useMutation({
    mutationFn: (pseudonymId: string) =>
      api(
        `/books/authors/${encodeURIComponent(overview.data!.author.identityId)}/pseudonyms/${encodeURIComponent(pseudonymId)}`,
        { method: "DELETE" }
      ),
    onSuccess: () => {
      setNotice({ tone: "info", text: t("authorOverview.unlinked") });
      refresh();
    },
    onError: fail,
  });

  if (overview.isPending)
    return (
      <p role="status" className="p-5 text-ui">
        {t("common.loading")}
      </p>
    );
  if (overview.isError)
    return (
      <div className="px-4 py-8 md:px-5">
        <QueryErrorState
          error={overview.error}
          onRetry={() => void overview.refetch()}
          code="AUTHOR"
        />
      </div>
    );
  const data = overview.data;
  const totals = ownershipTotals(data.works);
  const aka = alsoKnownAsLine(data.pseudonyms);
  const writesBlocked = !observe.mutationsAllowed;
  return (
    <div className="px-4 pb-16 md:px-5">
      <Breadcrumb
        items={[{ label: t("bookDetailPage.books"), href: "/books" }, { label: data.author.name }]}
      />
      <PageHeader {...{ title: data.author.name }} subtitle={t("authorOverview.subtitle")} />
      <CreatorFollowPanel name={data.author.name} authorId={data.author.identityId} />
      {aka && <p className="mt-1 text-ui text-ink-2">{aka}</p>}
      {data.requestedAuthorId !== data.author.identityId && (
        <p role="status" className="mt-2 text-meta text-ink-3">
          {t("authorOverview.viewingPseudonym")}
        </p>
      )}
      <p className="mt-2 text-meta text-ink-3">{t("authorOverview.totals", totals)}</p>
      {notice && (
        <p
          role={notice.tone === "danger" ? "alert" : "status"}
          className={`mt-3 border-l-2 px-3 py-2 text-meta text-ink-2 ${notice.tone === "danger" ? "border-danger bg-danger/5" : "border-info bg-info/5"}`}
        >
          {notice.text}
        </p>
      )}
      <section aria-label={t("authorOverview.table", { name: data.author.name })} className="mt-4">
        {data.works.length === 0 ? (
          <EmptyState
            {...{ title: t("authorOverview.empty") }}
            description={t("authorOverview.subtitle")}
          />
        ) : (
          <LibraryTable minWidth={720}>
            <thead>
              <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                <th className="py-2 pr-3 font-medium">{t("authorOverview.work")}</th>
                <th className="w-32 py-2 pr-3 font-medium">{t("authorOverview.ebook")}</th>
                <th className="w-32 py-2 pr-3 font-medium">{t("authorOverview.audiobook")}</th>
                <th className="w-44 py-2 font-medium">{t("authorOverview.follow")}</th>
              </tr>
            </thead>
            <tbody>
              {data.works.map((work) => (
                <tr
                  key={work.identityId}
                  id={`book-series-work-${work.identityId}`}
                  className="scroll-mt-24 border-b border-rule align-middle"
                >
                  <td className="py-2 pr-3">
                    <Link
                      to="/books/$id"
                      params={{ id: work.identityId }}
                      className="font-medium text-ink hover:text-accent"
                    >
                      {work.title}
                    </Link>
                    <span className="block text-meta text-ink-3">
                      {[
                        work.year !== null ? String(work.year) : null,
                        work.seriesName
                          ? `${work.seriesName}${work.seriesPosition != null ? ` #${work.seriesPosition}` : ""}`
                          : null,
                        work.publishedAs
                          ? t("authorOverview.publishedAs", { name: work.publishedAs })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </td>
                  <td className="py-2 pr-3">
                    <StateChip tone={ownershipTone(work.ebook)}>
                      {ownershipLabel(work.ebook)}
                    </StateChip>
                  </td>
                  <td className="py-2 pr-3">
                    {work.audiobookEditionId ? (
                      <Link
                        to="/audiobooks/$id"
                        params={{ id: work.audiobookEditionId }}
                        className="inline-flex"
                      >
                        <StateChip tone={ownershipTone(work.audiobook)}>
                          {ownershipLabel(work.audiobook)}
                        </StateChip>
                      </Link>
                    ) : (
                      <StateChip tone={ownershipTone(work.audiobook)}>
                        {ownershipLabel(work.audiobook)}
                      </StateChip>
                    )}
                  </td>
                  <td className="py-2">
                    <FollowCell work={work} />
                  </td>
                </tr>
              ))}
            </tbody>
          </LibraryTable>
        )}
      </section>
      {isAdmin && (
        <section
          aria-labelledby="author-pseudonyms"
          className="mt-6 grid gap-2 rounded-panel border border-rule p-3"
        >
          <h2 id="author-pseudonyms" className="text-title font-semibold">
            {t("authorOverview.pseudonyms")}
          </h2>
          <p className="text-meta text-ink-3">{t("authorOverview.pseudonymsHint")}</p>
          {data.pseudonyms.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {data.pseudonyms.map((pseudonym) => (
                <li
                  key={pseudonym.identityId}
                  className="flex items-center gap-1 rounded-control border border-rule px-2"
                >
                  <span className="text-ui">{pseudonym.name}</span>
                  <Button
                    variant="ghost"
                    disabled={writesBlocked || unlink.isPending}
                    onClick={() => unlink.mutate(pseudonym.identityId)}
                  >
                    {t("authorOverview.unlink", { name: pseudonym.name })}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <SelectInput
              aria-label={t("authorOverview.pseudonymSelect")}
              value={candidate}
              onChange={(event) => setCandidate(event.target.value)}
              className="w-auto min-w-56"
            >
              <option value="">{t("authorOverview.pseudonymChoose")}</option>
              {data.linkCandidates.map((option) => (
                <option key={option.identityId} value={option.identityId}>
                  {option.name}
                </option>
              ))}
            </SelectInput>
            <Button
              variant="primary"
              disabled={!candidate || writesBlocked || link.isPending}
              onClick={() => link.mutate(candidate)}
            >
              {t("authorOverview.link")}
            </Button>
          </div>
          {observe.observing && (
            <p className="text-meta text-ink-3">{t("authorOverview.observe")}</p>
          )}
        </section>
      )}
    </div>
  );
}
