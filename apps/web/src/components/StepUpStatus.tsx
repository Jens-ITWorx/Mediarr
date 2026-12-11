import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";

/** Displays the server's recorded assurance window; authorization remains server-owned. */
export function StepUpStatus() {
  const session = useSession();
  const data = session.isSuccess ? session.data : null;
  const verified = data?.mfaVerifiedAt ? Date.parse(data.mfaVerifiedAt) : NaN;
  const until = data?.stepUpExpiresAt ? Date.parse(data.stepUpExpiresAt) : NaN;
  const sessionUntil = data?.expiresAt ? Date.parse(data.expiresAt) : NaN;
  if (!data?.user || data.mfaEnrollmentRequired || !Number.isFinite(verified) || !Number.isFinite(until) || !Number.isFinite(sessionUntil) || until <= verified) return null;
  return <AssuranceWindow key={JSON.stringify([data.user.id, data.user.role, verified, until, sessionUntil])} until={Math.min(until, sessionUntil)} />;
}

function AssuranceWindow({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      const current = Date.now(); setNow(current);
      if (current >= until && timer !== undefined) { window.clearInterval(timer); timer = undefined; }
    };
    if (Date.now() < until) timer = window.setInterval(tick, 1000);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", tick); document.removeEventListener("visibilitychange", tick); };
  }, [until]);
  const seconds = Math.ceil((until - now) / 1000);
  if (seconds <= 0) return null;
  const remaining = seconds >= 60 ? t("stepUpStatus.minutes", { count: formatNumber(Math.ceil(seconds / 60)) }) : t("stepUpStatus.seconds", { count: formatNumber(seconds) });
  return <div role="region" aria-label={t("stepUpStatus.label", { remaining })} className="flex justify-end border-b border-rule bg-shell/95 px-3 py-1 md:px-4" data-step-up-status="">
    <Link to="/security" className="max-w-full rounded-control border border-rule bg-raised px-2 py-1 text-meta text-ink-2 hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">{t("stepUpStatus.label", { remaining })}</Link>
  </div>;
}
