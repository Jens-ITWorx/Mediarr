import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDate } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { showsShadowBlock } from "../lib/shadow-summary.js";
import { parseShadowTitle, shadowTitleLineKey, type ShadowTitleDecision } from "../lib/shadow-title.js";

function DecisionLine({ decision }: { decision: ShadowTitleDecision }) {
  const key = shadowTitleLineKey(decision);
  return (
    <li className="grid gap-0.5 border-l-2 border-rule pl-2">
      <span className="text-ui text-ink">
        {t(key, {
          date: formatDate(decision.comparedAt),
          mediarr: decision.mediarrRelease ?? "",
          donor: decision.donorRelease ?? t("shadowTitle.unknownRelease"),
          release: decision.mediarrRelease ?? decision.donorRelease ?? "",
        })}
      </span>
      {decision.itemTitle && <span className="text-meta text-ink-3">{decision.itemTitle}</span>}
      {key === "shadowTitle.line.notCompared" && decision.reason && (
        <span className="text-meta text-ink-3">{decision.reason}</span>
      )}
    </li>
  );
}

/**
 * SN116: on a movie or series page during Observe/Shadow, what Mediarr would have searched and
 * chosen, from saved Shadow comparisons only. Administrators only; it loads nothing otherwise.
 */
export function ShadowTitleDecisions({ resourceRef }: { resourceRef: string }) {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: admin });
  const visible = admin && showsShadowBlock(observe.known, observe.data?.takeoverMode);
  const answer = useQuery({
    queryKey: ["shadow-title", resourceRef],
    enabled: visible,
    retry: false,
    queryFn: async ({ signal }) => {
      const parsed = parseShadowTitle(await api<unknown>(`/migration/shadow/title?ref=${encodeURIComponent(resourceRef)}`, { signal }));
      if (!parsed) throw new Error(t("shadowTitle.unavailable"));
      return parsed;
    },
  });
  if (!visible || answer.isPending) return null;
  return (
    <section aria-label={t("shadowTitle.title")} className="mt-6 border-t border-rule pt-3">
      <h2 className="text-ui font-medium text-ink">{t("shadowTitle.title")}</h2>
      {answer.isError ? (
        <p className="mt-1 text-meta text-ink-3">{t("shadowTitle.unavailable")}</p>
      ) : answer.data.decisions.length === 0 ? (
        <p className="mt-1 text-meta text-ink-3">
          {answer.data.truncated ? t("shadowTitle.noneRecent") : t("shadowTitle.none")}{" "}
          <Link to="/shadow" className="text-accent underline">{t("shadowTitle.compare")}</Link>
        </p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {answer.data.decisions.map((decision, index) => (
            <DecisionLine key={`${decision.comparedAt}:${index}`} decision={decision} />
          ))}
        </ul>
      )}
    </section>
  );
}
