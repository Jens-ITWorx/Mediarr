import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDate } from "../lib/format.js";
import { parseRemovedTitle, removedReasonKey, removedTitleRef } from "../lib/removed-title.js";

/**
 * SN062: shown where a detail page found no title. When Mediarr recorded the removal it says when,
 * by whom and why, with the way to the history; otherwise the plain "not found" stays.
 */
export function RemovedTitleNotice({ kind, id, back }: { kind: string; id: string; back: { to: string; label: string } }) {
  const ref = removedTitleRef(kind, id);
  const lookup = useQuery({
    queryKey: ["library-removed", ref],
    enabled: ref !== null,
    retry: false,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const parsed = parseRemovedTitle(await api<unknown>(`/library/removed?ref=${encodeURIComponent(ref!)}`, { signal }));
      if (!parsed) throw new Error(t("removedTitle.unavailable"));
      return parsed;
    },
  });
  const removed = lookup.data?.removed ?? null;
  return (
    <div className="p-8">
      <h1 className="text-title font-semibold text-ink">{removed ? removed.title : t("detail.notFound")}</h1>
      {removed ? (
        <div className="mt-2 grid gap-1 text-ui text-ink-2">
          <p>
            {removed.by
              ? t("removedTitle.byWhom", { date: formatDate(removed.at), user: removed.by })
              : t("removedTitle.when", { date: formatDate(removed.at) })}
          </p>
          <p className="text-meta text-ink-3">
            {t("removedTitle.why", { reason: t(removedReasonKey(removed.reason)) })}
            {removed.blocksReacquire ? ` ${t("removedTitle.blocks")}` : ""}
          </p>
        </div>
      ) : lookup.isPending && ref ? (
        <p role="status" className="mt-2 text-meta text-ink-3">{t("removedTitle.checking")}</p>
      ) : (
        <p className="mt-2 text-meta text-ink-3">{lookup.isError ? t("removedTitle.unavailable") : t("removedTitle.noRecord")}</p>
      )}
      <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-ui">
        <Link to="/activity" className="text-accent underline">{t("removedTitle.history")}</Link>
        <Link to={back.to} className="text-accent underline">{back.label}</Link>
      </p>
    </div>
  );
}
