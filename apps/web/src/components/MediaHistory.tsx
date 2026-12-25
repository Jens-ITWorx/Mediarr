import { useQuery } from "@tanstack/react-query";
import type { ActivityItem, ActivityListResponse } from "@mediarr/contracts";
import { mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDate, formatDateTime } from "../lib/format.js";
import { groupHistory, historySentence, historyTypeLabel } from "../lib/history-sentence.js";
import { statusLabel } from "../lib/status-catalog.js";
import { QueryErrorState, SectionLabel, StateChip, type StateTone } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { ActivityReplacementFacts } from "./RecordedReplacementFacts.js";

export function mediaHistoryQueryPath(resourceRef: string, limit = 8): string {
  const normalized = resourceRef.trim();
  if (!normalized) throw new Error(t("mediaHistory.historyResourceReferenceIsRequired"));
  const params = new URLSearchParams({
    entity: normalized,
    limit: String(limit),
    order: "desc",
  });
  return `/activity/history?${params.toString()}`;
}

export function mediaHistoryHref(resourceRef: string): string {
  const normalized = resourceRef.trim();
  if (!normalized) throw new Error(t("mediaHistory.historyResourceReferenceIsRequired"));
  const params = new URLSearchParams({ tab: "history", entity: normalized });
  return `/activity?${params.toString()}`;
}

function toneForHistory(item: ActivityItem): StateTone {
  if (item.phase === "FAILED") return "danger";
  if (item.phase === "BLOCKED" || item.phase === "RECONCILING") return "warning";
  if (item.phase === "DOWNLOADING") return "downloading";
  if (item.phase === "IMPORTING" || item.phase === "VERIFYING") return "importing";
  if (item.phase === "COMPLETED") return "success";
  if (item.phase === "CANCELLED") return "neutral";
  return "info";
}

/** AU-E11: a state reads through the shared status catalog ("succeeded" → "Geslaagd"). */
function readable(value: string): string {
  return statusLabel(value);
}

export function MediaHistory({
  resourceRef,
  scopeNote,
  sentences = false,
}: {
  resourceRef: string;
  scopeNote?: string;
  /** OM018: show each event as one dated, readable sentence instead of state fragments. */
  sentences?: boolean;
}) {
  const session = useSession();
  const scope = mixedReadScope(session.data);
  const role = session.data?.user.role;
  const history = useQuery({
    queryKey: ["media-history", resourceRef, scope?.[0], scope?.[1], role],
    enabled: scope !== null && role !== undefined,
    queryFn: ({ signal }) => api<ActivityListResponse>(mediaHistoryQueryPath(resourceRef), { signal }),
    staleTime: 15_000,
  });
  if (!scope || !role) return null;
  const items = history.data?.items ?? [];
  const error = history.error;
  const showStale = history.isError && items.length > 0 &&
    (error instanceof TypeError || (error instanceof ApiRequestError && error.status >= 500));

  return (
    <section className="mt-8" aria-label={t("mediaHistory.history")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <SectionLabel as="h2" trailing={history.isSuccess || showStale ? String(items.length) : undefined}>{t("mediaHistory.history")}</SectionLabel>
        </div>
        <a
          href={mediaHistoryHref(resourceRef)}
          className="mb-3 text-meta font-medium text-accent underline underline-offset-2"
        >{t("mediaHistory.viewAllHistory")}</a>
      </div>
      {scopeNote ? <p className="mb-2 text-meta text-ink-3">{scopeNote}</p> : null}
      {history.isError && (
        <>
          {showStale && <p className="text-meta text-ink-2">{t("mediaHistory.staleHistory")}</p>}
          <QueryErrorState error={error} onRetry={() => void history.refetch()} />
        </>
      )}
      {history.isPending ? (
        <p role="status" className="py-3 text-sm text-ink-3">{t("mediaHistory.loadingRecentHistory")}</p>
      ) : history.isError && !showStale ? null : items.length === 0 ? (
        <p className="border-y border-rule py-4 text-sm text-ink-3">{t("mediaHistory.noCompletedOrFailedActivity")}</p>
      ) : (
        <div className="divide-y divide-rule border-y border-rule">
          {groupHistory(items).map(({ item, count, firstAt }) => (
            <article
              key={item.id}
              className="grid gap-1 py-2.5 md:grid-cols-[auto_minmax(0,1fr)_auto] md:items-start md:gap-3"
            >
              <StateChip tone={toneForHistory(item)}>{item.phase}</StateChip>
              <div className="min-w-0">
              {sentences ? (
                <p className="min-w-0 break-words text-ui">
                  <span className="font-medium">{formatDate(item.updatedAt)}:</span> {historySentence(item)}
                </p>
              ) : <div className="min-w-0">
                <p className="truncate text-ui font-medium">
                  {historyTypeLabel(item.type) ?? (item.entityTitle || item.type)}
                </p>
                <p className="text-meta text-ink-2">
                  {readable(item.state)}
                  {count > 1 ? ` · ${t("historyType.repeat", { count, first: formatDate(firstAt), last: formatDate(item.updatedAt) })}` : ""}
                  {item.representation ? ` · ${item.representation}` : ""}
                  {item.source ? ` · ${item.source}` : ""}
                  {item.client?.name ? ` · ${item.client.name}` : ""}
                </p>
                {item.error ? (
                  <p className="mt-1 text-meta text-danger">
                    {item.error.whatHappened}: {item.error.why}
                  </p>
                ) : null}
              </div>}
              <ActivityReplacementFacts item={item} />
              </div>
              <time
                dateTime={item.updatedAt}
                className="text-meta text-ink-3 md:text-right"
              >
                {formatDateTime(item.updatedAt)}
              </time>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
