import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import {
  BUCKET_LINKS,
  bucketText,
  digestWindow,
  parseActivityDigest,
  readLastSeen,
  writeLastSeen,
} from "../lib/activity-digest.js";
import { formatRecent } from "../lib/format.js";
import { ExactTime, Panel, QueryErrorState } from "./ui/index.js";

/** SN007 / OP024: what the automation did overnight, or since the viewer was last here. */
export function HomeActivityDigest() {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  // The window is fixed for this visit; the visit itself is recorded once the page has settled.
  const [span] = useState(() => digestWindow(actor ? readLastSeen(actor) : null, Date.now()));
  useEffect(() => {
    if (!actor) return;
    const timer = setTimeout(() => writeLastSeen(actor, new Date().toISOString()), 10_000);
    return () => clearTimeout(timer);
  }, [actor]);
  const digest = useQuery({
    queryKey: ["activity-digest", actor, span.since],
    enabled: actor !== null,
    queryFn: async ({ signal }) =>
      parseActivityDigest(await api<unknown>(`/activity/digest?since=${encodeURIComponent(span.since)}`, { signal })),
  });
  const now = Date.now();
  const title = span.away
    ? t("activityDigest.titleAway", { age: formatRecent(span.since, now) })
    : t("activityDigest.title");
  return (
    <section className="mt-4" aria-labelledby="activity-digest-title">
      <Panel>
        <h2 id="activity-digest-title" className="text-ui font-semibold text-ink">
          <ExactTime at={span.since}>{title}</ExactTime>
        </h2>
        {digest.isPending && (
          <p className="pt-2 text-ui text-ink-3" role="status" aria-live="polite">
            {t("activityDigest.loading")}
          </p>
        )}
        {digest.isError && <QueryErrorState error={digest.error} onRetry={() => void digest.refetch()} />}
        {digest.data && (
          <div className="grid gap-2 pt-2">
            {digest.data.groups.length === 0 ? (
              <p className="text-ui text-ink-2">{t("activityDigest.quiet")}</p>
            ) : (
              <ul className="grid gap-1 text-ui text-ink">
                {digest.data.groups.map((group) => {
                  const link = BUCKET_LINKS[group.bucket];
                  return (
                    <li key={group.bucket} className="flex flex-wrap items-baseline gap-x-2">
                      <Link to={link.to} {...(link.hash ? { hash: link.hash } : {})} className="font-medium text-accent underline">
                        {bucketText(group)}
                      </Link>
                      <span className="text-meta text-ink-3">
                        {t("activityDigest.latest", { age: formatRecent(group.latestAt, now) })}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            {digest.data.attention.open > 0 && (
              <p className="text-ui text-ink">
                <Link to="/operations" hash="attention" className="text-accent underline">
                  {t(
                    digest.data.attention.critical > 0 ? "activityDigest.attentionCritical" : "activityDigest.attention",
                    { open: digest.data.attention.open, critical: digest.data.attention.critical }
                  )}
                </Link>
              </p>
            )}
            {digest.data.truncated && <p className="text-meta text-ink-3">{t("activityDigest.truncated")}</p>}
          </div>
        )}
      </Panel>
    </section>
  );
}
