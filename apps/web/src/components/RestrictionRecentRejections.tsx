import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { parseRuleRejections, RULE_REJECTION_REASON_KEYS } from "../lib/restriction-rejections.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

/**
 * ST036: the releases this rule turned away in the last 30 days, read from the recorded decisions.
 * Loaded on request, so opening the restrictions page fires no extra reads.
 */
export function RestrictionRecentRejections({ ruleId, ruleName }: { ruleId: string; ruleName: string }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const query = useQuery({
    queryKey: ["release-restriction-rejections", ruleId],
    queryFn: async ({ signal }) => {
      const parsed = parseRuleRejections(
        await api<unknown>(`/policy/release-restrictions/${encodeURIComponent(ruleId)}/recent-rejections`, { signal })
      );
      if (!parsed) throw new Error(t("st036.invalid"));
      return parsed;
    },
    enabled: open,
    staleTime: 60_000,
  });
  return (
    <section className="mt-4 min-w-0" aria-label={t("st036.region", { name: ruleName })}>
      <Button variant="secondary" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((value) => !value)}>
        {open ? t("st036.hide") : t("st036.show")}
      </Button>
      {open ? (
        <div id={panelId} className="mt-2 min-w-0">
          {query.isPending ? (
            <p role="status" className="text-meta text-ink-3">
              {t("st036.loading")}
            </p>
          ) : query.isError ? (
            <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
          ) : query.data.rejections.length === 0 ? (
            <p className="text-meta text-ink-2">{t("st036.none", { days: query.data.windowDays })}</p>
          ) : (
            <>
              <p className="text-meta text-ink-2">
                {t("st036.summary", { count: query.data.rejections.length, days: query.data.windowDays })}
              </p>
              <ul className="mt-2 grid min-w-0 gap-1">
                {query.data.rejections.map((item, index) => (
                  <li
                    key={`${item.decidedAt}:${index}`}
                    className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-meta"
                  >
                    <span className="block break-all text-ink">{item.title}</span>
                    <span className="mt-0.5 block text-ink-3">
                      {[
                        item.indexers.join(", ") || t("st036.indexerUnknown"),
                        formatDateTime(item.decidedAt),
                        t(RULE_REJECTION_REASON_KEYS[item.reason]),
                      ].join(" · ")}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {query.data?.truncated ? (
            <p className="mt-2 text-meta text-warning">{t("st036.truncated", { count: query.data.scannedSnapshots })}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
