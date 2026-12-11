import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { quietNow } from "../lib/quiet-now.js";
import { UiIcon } from "./UiIcon.js";

/**
 * SN092: during notification quiet hours the top bar shows a moon with "Quiet until 07:00 ·
 * critical messages still come through", linking to the notification rules. It reads the windows
 * the session already carries (administrators) and re-checks the clock every minute.
 */
export function QuietHoursChip() {
  const session = useSession();
  const quiet = session.data?.preferences?.quiet ?? null;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!quiet || quiet.windows.length === 0) return;
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, [quiet]);
  const state = quietNow(quiet, now);
  if (!state) return null;
  const text = t(state.partial ? "quietChip.partly" : "quietChip.until", { time: state.until });
  const critical = t(state.criticalPasses ? "quietChip.criticalPass" : "quietChip.criticalHeld");
  return (
    <Link
      to="/integrations"
      hash="connections-notifications"
      aria-label={`${text} · ${critical}`}
      className="flex h-11 shrink-0 items-center gap-1 rounded-control border border-rule px-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:h-8"
    >
      <UiIcon name="bedtime" />
      <span className="hidden sm:inline">{text}</span>
      <span className="hidden text-ink-3 lg:inline">· {critical}</span>
    </Link>
  );
}
