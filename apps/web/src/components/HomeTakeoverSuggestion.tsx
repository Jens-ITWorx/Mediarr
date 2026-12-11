import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { mixedReadScope, useSession } from "../auth.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { useShadowSummary } from "../lib/shadow-summary-query.js";
import { readDismissed, storeDismissed, takeoverSuggestions } from "../lib/takeover-suggestion.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";

const DOMAIN_LABEL = { movie: "wanted.domain.movie", series: "wanted.domain.series" } as const;

/**
 * SN115: during Observe, an administrator sees one card per media type that has agreed with the
 * old stack for a week ("Ready to take over Films?") with the evidence and a link to the Migration
 * page. It never switches anything itself; "Not now" puts the card aside for seven days.
 */
export function HomeTakeoverSuggestion() {
  const session = useSession();
  const observe = useObserveMode();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const eligible = scope !== null && session.data?.user.role === "admin" && observe.data?.observe === true && Boolean(observe.data.since);
  if (!eligible || !scope) return null;
  return <Suggestions key={JSON.stringify(scope)} scope={scope} observe={observe.data!} />;
}

function Suggestions({ scope, observe }: { scope: readonly [string, boolean]; observe: { observe: boolean; since?: string | null } }) {
  const summary = useShadowSummary(scope);
  const [dismissed, setDismissed] = useState(readDismissed);
  const ready = takeoverSuggestions(summary.isSuccess ? summary.data : null, observe, dismissed);
  if (ready.length === 0) return null;
  return (
    <>
      {ready.map((entry) => (
        <section key={entry.domain} aria-labelledby={`takeover-suggestion-${entry.domain}`} className="mt-3 rounded-panel border border-success/40 bg-success/5 p-3 max-sm:order-2">
          <h2 id={`takeover-suggestion-${entry.domain}`} className="flex items-center gap-2 text-ui font-semibold text-ink">
            <UiIcon name="verified" className="text-success" />
            {t("sn115.title", { domain: t(DOMAIN_LABEL[entry.domain]) })}
          </h2>
          <p className="mt-1 text-meta text-ink-2">
            {t("sn115.evidence", { same: entry.same, verdicts: entry.verdicts, percent: entry.percent, days: entry.observeDays })}
          </p>
          <p className="mt-1 text-meta text-ink-3">{t("sn115.never")}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Link to="/migration" hash="cutover-checklist" className="text-meta font-medium text-accent underline underline-offset-4">
              {t("sn115.review")}
            </Link>
            <Button
              variant="ghost"
              onClick={() => {
                const next = { ...dismissed, [entry.domain]: Date.now() };
                storeDismissed(next);
                setDismissed(next);
              }}
            >
              {t("sn115.notNow")}
            </Button>
          </div>
        </section>
      ))}
    </>
  );
}
