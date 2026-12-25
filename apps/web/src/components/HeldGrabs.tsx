import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { holdCountdown, readHeldAcquisitions, type HeldAcquisition } from "../lib/held-grabs.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function countdownText(hold: HeldAcquisition, now: number): string {
  if (hold.holdEndedAt) return t("st041.holdEnded");
  const left = holdCountdown(hold.nextAt, now);
  if (left.state === "unknown") return t("st041.unknownTime");
  if (left.state === "due") return hold.kind === "delay" ? t("st041.dueDelay") : t("st041.dueRetry");
  const time =
    left.hours > 0
      ? t("st041.hoursMinutes", { hours: left.hours, minutes: left.remainderMinutes })
      : t("st041.minutes", { minutes: left.minutes });
  if (hold.kind === "delay") return t("st041.waitingDelay", { time });
  if (hold.kind === "budget") return t("st041.waitingBudget", { time });
  return t("st041.waitingRetry", { time });
}

/**
 * ST041 — grabs that wait for a better release (delay profile), with time left and "Grab now".
 * Grab now only ends the hold; the normal acquisition path runs on the next sweep. Refused under
 * Observe (the button is disabled and the server refuses as well).
 */
export function HeldGrabs({
  holds,
  showTitles = false,
  onChanged,
}: {
  holds: HeldAcquisition[];
  showTitles?: boolean;
  onChanged?: () => unknown;
}) {
  const now = useNow();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin && holds.some((hold) => hold.canGrabNow) });
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const grabNow = useMutation({
    mutationFn: (id: string) => api<{ ended: true }>(`/acquisition/holds/${encodeURIComponent(id)}/grab-now`, { method: "POST" }),
    onSuccess: async () => {
      setMessage({ tone: "success", text: t("st041.grabNowQueued") });
      await onChanged?.();
    },
    onError: (error) => setMessage({ tone: "danger", text: t("st041.grabNowFailed", { message: error instanceof Error ? error.message : String(error) }) }),
  });
  if (holds.length === 0) return null;
  const blocked = !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  return (
    <section aria-label={t("st041.region")} className="mt-4 border-y border-rule py-3 text-ui">
      <ul className="grid gap-2">
        {holds.map((hold) => (
          <li key={hold.id} className="flex min-w-0 flex-wrap items-center gap-2">
            <StateChip tone={hold.holdEndedAt ? "info" : "warning"}>
              {hold.kind === "delay" ? t("st041.chipDelay") : hold.kind === "budget" ? t("st041.chipBudget") : t("st041.chipRetry")}
            </StateChip>
            {showTitles || hold.resourceRef.startsWith("episode:") || hold.resourceRef.startsWith("season:") ? (
              hold.href ? (
                <a href={hold.href} className="min-w-0 break-words font-medium text-ink underline-offset-2 hover:underline">{hold.label}</a>
              ) : (
                <span className="min-w-0 break-words font-medium">{hold.label}</span>
              )
            ) : null}
            {hold.slotKey && hold.slotKey !== "default" ? <span className="text-meta text-ink-3">{hold.slotKey}</span> : null}
            <span className="text-ink-2">{countdownText(hold, now)}</span>
            <span className="text-meta text-ink-3">{t("st041.until", { at: formatDateTime(hold.nextAt) })}</span>
            {hold.canGrabNow ? (
              <Button
                variant="secondary"
                disabled={blocked || grabNow.isPending}
                onClick={() => grabNow.mutate(hold.id)}
              >
                {t("st041.grabNow")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {blocked && holds.some((hold) => hold.canGrabNow) ? (
        <p className="mt-2 text-meta text-ink-3">
          {observe.data?.observe ? t("ux.observe.mutationsDenied") : !isAdmin ? t("st041.adminOnly") : t("st041.stateUnknown")}
        </p>
      ) : null}
      {message ? (
        <p role={message.tone === "danger" ? "alert" : "status"} className={`mt-2 text-meta ${message.tone === "danger" ? "text-danger" : "text-ink-2"}`}>
          {message.text}
        </p>
      ) : null}
    </section>
  );
}

/** The titles behind the chain's Choice number, on that station's own page. */
export function WaitingChoices() {
  const session = useSession();
  const holds = useQuery({
    queryKey: ["acquisition-holds"],
    queryFn: async () => readHeldAcquisitions((await api<{ holds: unknown }>("/acquisition/holds")).holds),
    enabled: session.data?.user.role === "admin",
    refetchInterval: 60_000,
  });
  if (holds.isError)
    return <p role="alert" className="mt-4 text-ui text-danger">{t("st041.listError", { message: holds.error.message })}</p>;
  if (!holds.data?.length) return null;
  return (
    <section className="mb-6" aria-labelledby="waiting-choices">
      <h2 id="waiting-choices" className="text-body text-ink">{t("chain.waitingTitle")}</h2>
      <HeldGrabs holds={holds.data} showTitles onChanged={() => holds.refetch()} />
    </section>
  );
}

/** ST041 — every grab a delay profile currently holds back; loads when opened (settings). */
export function WaitingGrabsDetails() {
  const [open, setOpen] = useState(false);
  const holds = useQuery({
    queryKey: ["acquisition-holds"],
    queryFn: async () => readHeldAcquisitions((await api<{ holds: unknown }>("/acquisition/holds")).holds),
    enabled: open,
    refetchInterval: open ? 60_000 : false,
  });
  return (
    <details className="mt-4 border-t border-rule pt-3 text-ui" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("st041.listTitle")}</summary>
      {open && holds.isPending ? <p role="status" className="mt-2 text-meta">{t("st041.listLoading")}</p> : null}
      {holds.isError ? <p role="alert" className="mt-2">{t("st041.listError", { message: holds.error.message })}</p> : null}
      {holds.data && holds.data.length === 0 ? <p className="mt-2 text-meta text-ink-3">{t("st041.listEmpty")}</p> : null}
      {holds.data && holds.data.length > 0 ? (
        <HeldGrabs holds={holds.data} showTitles onChanged={() => holds.refetch()} />
      ) : null}
    </details>
  );
}
