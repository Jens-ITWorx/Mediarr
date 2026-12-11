import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import {
  originLabel,
  parseIndexerProvenance,
  provenanceSummary,
  type IndexerOrigin,
} from "../lib/indexer-provenance.js";
import { QueryErrorState, StateChip, type StateTone } from "./ui/index.js";

const ORIGIN_TONE: Record<IndexerOrigin, StateTone> = {
  prowlarr: "info",
  mediarr: "success",
  unknown: "neutral",
};

/** Query key under ["indexers"], so editing an indexer refreshes its origin as well. */
export const PROWLARR_DEPENDENCY_KEY = ["indexers", "provenance"] as const;

/**
 * ST043: which indexers came from Prowlarr, which were added in Mediarr and which cannot be proven,
 * plus what still depends on Prowlarr. Admin-only and read-only; it never changes an indexer.
 */
export function ProwlarrDependencyPanel({
  heading = "h2",
  compareLink = false,
}: {
  heading?: "h2" | "h3";
  compareLink?: boolean;
}) {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const admin = session.data?.user.role === "admin";
  const titleId = useId();
  const provenance = useQuery({
    queryKey: [...PROWLARR_DEPENDENCY_KEY, actor],
    enabled: admin && actor !== null,
    queryFn: async ({ signal }) => parseIndexerProvenance(await api<unknown>("/indexers/provenance", { signal })),
  });
  if (!admin) return null;
  const Heading = heading;
  const data = provenance.data;
  return (
    <section aria-labelledby={titleId} className="mt-5 rounded-panel border border-rule bg-raised px-4 py-3">
      <Heading id={titleId} className="text-ui font-semibold text-ink">
        {t("indexerProvenance.title")}
      </Heading>
      <p className="mt-1 text-meta text-ink-3">{t("indexerProvenance.hint")}</p>
      {provenance.isPending && (
        <p className="py-2 text-ui text-ink-3" role="status" aria-live="polite">
          {t("indexerProvenance.loading")}
        </p>
      )}
      {provenance.isError && <QueryErrorState error={provenance.error} onRetry={() => void provenance.refetch()} />}
      {data && (
        <div className="mt-2 grid gap-1">
          {provenanceSummary(data).map((line) => (
            <p key={line} className="text-ui text-ink-2">
              {line}
            </p>
          ))}
          {data.truncated && (
            <p className="mt-1 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink" role="status">
              {t("indexerProvenance.truncated")}
            </p>
          )}
          {data.prowlarrConnected && data.indexers.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-ui font-medium text-ink">
                {t("indexerProvenance.listLabel")} ({data.counts.total})
              </summary>
              <ul className="mt-2 max-h-72 overflow-auto">
                {data.indexers.map((row) => (
                  <li
                    key={row.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-rule py-1.5 last:border-b-0"
                  >
                    <span className="min-w-0 flex-1 basis-40 text-ui text-ink [overflow-wrap:anywhere]">{row.name}</span>
                    <StateChip tone={ORIGIN_TONE[row.origin]}>{originLabel(row.origin)}</StateChip>
                    {row.relaysThroughProwlarr && (
                      <span className="text-meta text-ink-3">{t("indexerProvenance.relaysTag")}</span>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {compareLink && (
        <p className="mt-2 text-meta">
          <Link to="/migration" hash="migration-prowlarr" className="text-accent underline">
            {t("indexerProvenance.compareLink")}
          </Link>
        </p>
      )}
    </section>
  );
}
