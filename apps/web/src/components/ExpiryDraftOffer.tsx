import { useEffect, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { discardDraft, readDraft, restoreExpiryDraft, type ExpiryDraft } from "../lib/expiry-drafts.js";
import { formatClockTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * SN084: after signing in again, the page whose form was being edited when the session expired
 * offers its kept draft back (secret fields were never kept). Restore only fills the fields in;
 * saving stays your own click. Discard forgets it.
 */
export function ExpiryDraftOffer() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [draft, setDraft] = useState<ExpiryDraft | null>(null);
  const [result, setResult] = useState<{ restored: number; total: number } | null>(null);
  useEffect(() => {
    setDraft(readDraft(pathname));
    setResult(null);
  }, [pathname]);
  if (!draft && !result) return null;
  return (
    <section aria-label={t("sn084.region")} className="mx-auto mt-3 max-w-[96rem] px-4 md:px-7">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-panel border border-info/40 bg-info/10 px-3 py-2 text-meta text-ink">
        {result ? (
          <span role="status">
            {result.restored === result.total
              ? t("sn084.restoredAll", { count: result.restored })
              : t("sn084.restoredSome", { restored: result.restored, total: result.total })}
          </span>
        ) : (
          <>
            <span>{t("sn084.kept", { time: formatClockTime(draft!.at), count: draft!.fields.length })}</span>
            <span className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => {
                  const restored = restoreExpiryDraft(draft!);
                  setResult({ restored, total: draft!.fields.length });
                  discardDraft(pathname);
                  setDraft(null);
                }}
              >
                {t("sn084.restore")}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  discardDraft(pathname);
                  setDraft(null);
                }}
              >
                {t("sn084.discard")}
              </Button>
            </span>
          </>
        )}
        {result && <Button variant="ghost" onClick={() => setResult(null)}>{t("sn084.close")}</Button>}
      </div>
    </section>
  );
}
