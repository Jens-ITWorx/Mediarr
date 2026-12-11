import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { parseFailurePatterns, patternText } from "../lib/failure-patterns.js";
import { formatRecent } from "../lib/format.js";
import { QueryErrorState } from "./ui/index.js";

/** OP078: indexers or clients where failures cluster this week. It points, it never disables. */
export function FailurePatterns({ scope }: { scope: readonly unknown[] }) {
  const patterns = useQuery({
    queryKey: ["recovery", "failure-patterns", ...scope],
    refetchInterval: 120_000,
    queryFn: async ({ signal }) => parseFailurePatterns(await api<unknown>("/recovery/failure-patterns", { signal })),
  });
  if (patterns.isError) return <QueryErrorState error={patterns.error} onRetry={() => void patterns.refetch()} />;
  const flagged = patterns.data?.patterns.filter((pattern) => pattern.flagged) ?? [];
  if (flagged.length === 0) return null;
  const now = Date.now();
  return (
    <section aria-label={t("failurePatterns.title")} className="mt-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink">
      <p className="font-medium">{t("failurePatterns.title")}</p>
      <ul className="mt-1 grid gap-1">
        {flagged.map((pattern) => (
          <li key={`${pattern.source}:${pattern.id}`} className="grid gap-0.5">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <Link to={pattern.source === "indexer" ? "/indexers" : "/settings"} {...(pattern.source === "client" ? { hash: "download-clients" } : {})} className="text-accent underline">
                {patternText(pattern)}
              </Link>
              {pattern.latestFailureAt && (
                <span className="text-meta text-ink-3">{t("failurePatterns.latest", { age: formatRecent(pattern.latestFailureAt, now) })}</span>
              )}
            </span>
            {pattern.latestReason && <span className="text-meta text-ink-2 [overflow-wrap:anywhere]">{pattern.latestReason}</span>}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-meta text-ink-2">{t("failurePatterns.hint")}</p>
    </section>
  );
}
