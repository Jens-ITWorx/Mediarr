import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { canRetainCachedQueryData, withReadableQueryData } from "../lib/cached-read.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import {
  readComicCreators,
  readComicCreatorLibrary,
  creatorFilter,
  type ComicCreatorDetail,
} from "../lib/comic-creators.js";
import { t } from "../i18n/messages.js";
import { formatNumber, formatDateTime } from "../lib/format.js";
import { Button, ExactTime, PageHeader, QueryErrorState } from "./ui/index.js";
import { confirmAction } from "./ConfirmHost.js";
import { JobFeedback } from "./JobFeedback.js";

function useCreatorRead() {
  const session = useSession(),
    qc = useQueryClient(),
    scope = mixedReadScope(session.data);
  const current = () =>
    Boolean(
      scope &&
      session.isSuccess &&
      isCurrentMixedReadScope(qc, scope) &&
      qc.getQueryState(["session"])?.fetchStatus === "idle" &&
      !qc.getQueryState(["session"])?.isInvalidated &&
      qc.getQueryData<typeof session.data>(["session"])?.user.role === session.data?.user.role
    );
  return {
    qc,
    scope,
    current,
    admin: session.data?.user.role === "admin",
    role: session.data?.user.role,
  };
}

export function RecordedComicCreators({ data }: { data: ComicCreatorDetail }) {
  return (
    <>
      <p className="text-meta text-ink-3">{t("comicCreators.coverage")}</p>
      {data.credits.length === 0 ? (
        <p className="text-meta text-ink-3">{t("comicCreators.unknown")}</p>
      ) : (
        <ul className="space-y-2">
          {data.credits.map((credit) => (
            <li key={`${credit.labelKey}:${credit.role}`} className="text-ui">
              <span className="mr-2 text-ink-3">{t(`comicInfoCheck.field.${credit.role}`)}</span>
              <Link
                to="/comics"
                search={{ creator: credit.labelKey, role: credit.role }}
                aria-label={t("comicCreators.filterFor", {
                  label: credit.label,
                  role: t(`comicInfoCheck.field.${credit.role}`),
                })}
                className="inline-flex min-h-11 items-center break-words text-accent hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent md:min-h-0"
              >
                {credit.label}
              </Link>
              <ul className="text-meta text-ink-3">
                {credit.sources.map((source) => (
                  <li key={source.kind}>
                    {source.kind === "comicvine" ? (
                      <a
                        href="https://comicvine.gamespot.com/"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-accent hover:underline"
                      >
                        ComicVine
                      </a>
                    ) : (
                      "ComicInfo.xml"
                    )}
                    {" · "}
                    <ExactTime at={source.observedAt}>
                      {formatDateTime(source.observedAt)}
                    </ExactTime>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      <ul className="flex flex-wrap gap-x-3 text-meta text-ink-3">
        {data.sources.map((source) => (
          <li key={source.kind}>
            {source.kind === "comicinfo" ? "ComicInfo.xml" : "ComicVine"}:{" "}
            {t(`comicCreators.source.${source.state}`)}
          </li>
        ))}
      </ul>
    </>
  );
}

export function ComicCreatorCredits({ issueId }: { issueId: string }) {
  const read = useCreatorRead(),
    key = ["comics", "creators", "issue", issueId, ...(read.scope ?? []), read.role];
  const query = withReadableQueryData(
    useQuery({
      queryKey: key,
      enabled: read.current(),
      retry: false,
      gcTime: 0,
      queryFn: async ({ signal }) => {
        if (!read.current()) throw new Error();
        const value = readComicCreators(
          await api<unknown>(`/comics/issues/${encodeURIComponent(issueId)}/creators`, { signal }),
          issueId
        );
        if (!read.current() || !value) throw new Error();
        return value;
      },
    })
  );
  const observe = useMutation({
    mutationFn: async () => {
      if (!read.current() || !read.admin) throw new Error();
      const value = readComicCreators(
        await api<unknown>(`/comics/issues/${encodeURIComponent(issueId)}/creators/observe`, {
          method: "POST",
          body: "{}",
        }),
        issueId
      );
      if (!read.current() || !value) throw new Error();
      read.qc.setQueryData(key, value);
      void read.qc.invalidateQueries({ queryKey: ["comics", "creators", "library"] });
    },
    onError: (error) => revalidateSessionAfterReadRefusal(read.qc, error, key),
  });
  const sourceDenied =
    observe.isError &&
    !canRetainCachedQueryData(observe.error) &&
    query.dataUpdatedAt <= observe.submittedAt;
  if (!read.current())
    return (
      <p role="status" className="text-meta">
        {t("common.loading")}
      </p>
    );
  return (
    <section className="mt-3 space-y-2 border-t border-rule pt-3">
      <h3 className="text-ui font-semibold">{t("comicCreators.title")}</h3>
      {query.isPending ? (
        <p role="status">{t("common.loading")}</p>
      ) : query.data && !sourceDenied ? (
        <RecordedComicCreators data={query.data} />
      ) : null}
      {query.isError && (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}
      {read.admin && (
        <Button
          variant="secondary"
          disabled={observe.isPending || query.isFetching}
          onClick={() => observe.mutate()}
        >
          {t(observe.isPending ? "comicCreators.observing" : "comicCreators.observe")}
        </Button>
      )}
      {observe.isError && <QueryErrorState error={observe.error} />}
    </section>
  );
}

export function ComicCreatorIndex() {
  const read = useCreatorRead(),
    lock = useRef(false),
    [confirming, setConfirming] = useState(false),
    [job, setJob] = useState<{ id: string; scope: string } | null>(null),
    scopeKey = JSON.stringify([read.scope, read.role]);
  const index = useMutation({
    mutationFn: async () => {
      if (!read.current() || !read.admin) throw new Error();
      const value = z
        .object({ jobId: z.uuid() })
        .strict()
        .parse(
          await api<unknown>("/comics/creators/index", {
            method: "POST",
            body: JSON.stringify({ confirmed: true }),
          })
        );
      if (!read.current()) throw new Error();
      return { id: value.jobId, scope: scopeKey };
    },
    onSuccess: setJob,
    onError: (error) =>
      revalidateSessionAfterReadRefusal(read.qc, error, ["comics", "creators", "index"]),
  });
  if (!read.admin) return null;
  return (
    <div className="space-y-2">
      <Button
        variant="ghost"
        disabled={!read.current() || index.isPending || confirming}
        onClick={() =>
          void (async () => {
            if (lock.current || !read.current()) return;
            lock.current = true;
            setConfirming(true);
            try {
              if (
                await confirmAction(t("comicCreators.indexConfirm"), {
                  confirmLabel: t("comicCreators.index"),
                })
              ) {
                if (read.current()) index.mutate();
              }
            } finally {
              lock.current = false;
              setConfirming(false);
            }
          })()
        }
      >
        {t(index.isPending ? "comicCreators.indexing" : "comicCreators.index")}
      </Button>
      <p className="text-meta text-ink-3">{t("comicCreators.indexHint")}</p>
      {index.isError && <QueryErrorState error={index.error} />}
      {job?.scope === scopeKey && read.current() && (
        <JobFeedback jobId={job.id} label={t("comicCreators.index")} refreshKey="comics" />
      )}
    </div>
  );
}

export function ComicCreatorLibrary({ labelKey, role }: { labelKey: string; role: string }) {
  const read = useCreatorRead(),
    filter = creatorFilter(labelKey, role),
    [cursors, setCursors] = useState<(string | null)[]>([null]),
    cursor = cursors.at(-1) ?? null;
  const query = withReadableQueryData(
    useQuery({
      queryKey: [
        "comics",
        "creators",
        "library",
        labelKey,
        role,
        cursor,
        ...(read.scope ?? []),
        read.role,
      ],
      enabled: read.current() && filter !== null,
      retry: false,
      gcTime: 0,
      queryFn: async ({ signal }) => {
        if (!read.current() || !filter) throw new Error();
        const params = new URLSearchParams({ labelKey: filter.labelKey });
        if (filter.role) params.set("role", filter.role);
        if (cursor) params.set("cursor", cursor);
        const value = readComicCreatorLibrary(
          await api<unknown>(`/comics/creators/library?${params}`, { signal }),
          labelKey,
          filter.role
        );
        if (!read.current() || !value) throw new Error();
        return value;
      },
    })
  );
  return (
    <div className="mx-auto max-w-7xl space-y-4 px-3 pb-8 md:px-4">
      <PageHeader
        title={(read.current() ? query.data?.label : null) ?? t("comicCreators.filteredTitle")}
        subtitle={t("comicCreators.coverage")}
        actions={
          <Link
            to="/comics"
            search={{}}
            className="inline-flex min-h-11 items-center text-accent hover:underline"
          >
            {t("comicCreators.back")}
          </Link>
        }
      />
      {!filter ? (
        <p role="alert">{t("comicCreators.invalidFilter")}</p>
      ) : !read.current() || query.isPending ? (
        <p role="status">{t("common.loading")}</p>
      ) : (
        <>
          {query.isError && (
            <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
          )}
          {query.data && (
            <>
              <p className="text-meta text-ink-3">
                {t("comicCreators.scanned", { count: formatNumber(query.data.scanned) })}
              </p>
              {query.data.items.length === 0 ? (
                <p>{t("comicCreators.emptyPage")}</p>
              ) : (
                <ul className="divide-y divide-rule">
                  {query.data.items.map((item) => (
                    <li key={item.issueId} className="py-3">
                      <Link
                        to="/comics/$id"
                        params={{ id: item.seriesId }}
                        search={{ issue: item.issueId }}
                        className="inline-flex min-h-11 items-center text-accent hover:underline"
                      >
                        {item.seriesTitle} #{item.issueIdentifier}
                        {item.title ? ` · ${item.title}` : ""}
                      </Link>
                      <p className="text-meta text-ink-3">
                        {item.credits
                          .map((credit) => t(`comicInfoCheck.field.${credit.role}`))
                          .join(" · ")}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="ghost"
                  disabled={cursors.length === 1 || query.isFetching}
                  onClick={() => setCursors((old) => old.slice(0, -1))}
                >
                  {t("comicCreators.previous")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={!query.data.nextCursor || query.isFetching}
                  onClick={() => {
                    const next = query.data?.nextCursor;
                    if (next) setCursors((old) => [...old, next]);
                  }}
                >
                  {t("comicCreators.next")}
                </Button>
              </div>
            </>
          )}
        </>
      )}
      <ComicCreatorIndex />
    </div>
  );
}
