import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { sessionExpiresSoon } from "../lib/session-expiry.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";

/**
 * MA100: a quiet strip during the last day of a session, with "Stay signed in". The server moves
 * only this session forward and never past its absolute bound; when that bound is reached the strip
 * says when a new sign-in is needed instead of offering the button again.
 */
export function SessionExpiryNotice() {
  const session = useSession();
  const client = useQueryClient();
  const [now, setNow] = useState(() => Date.now());
  const [atBound, setAtBound] = useState(false);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const extend = useMutation({
    mutationFn: () => api<{ expiresAt: string; extendable: boolean }>("/auth/session/extend", { method: "POST" }),
    onSuccess: (result) => {
      client.setQueryData(["session"], (old: unknown) =>
        old && typeof old === "object" ? { ...old, expiresAt: result.expiresAt } : old
      );
      setAtBound(!result.extendable);
      setNow(Date.now());
    },
  });
  const expiresAt = session.data?.expiresAt;
  if (!session.data || !sessionExpiresSoon(expiresAt, now)) return null;
  return (
    <div aria-live="polite" className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-rule bg-raised/80 px-4 py-1.5 text-meta text-warning">
      <span className="inline-flex items-center gap-1.5">
        <UiIcon name="timer" className="text-ui" />
        {atBound
          ? t("ma100.atBound", { time: formatDateTime(expiresAt) })
          : t("ma100.expiresSoon", { time: formatDateTime(expiresAt) })}
      </span>
      {!atBound && (
        <Button variant="ghost" className="md:min-h-6 md:py-0.5" disabled={extend.isPending} onClick={() => extend.mutate()}>
          {t("ma100.stay")}
        </Button>
      )}
      {extend.isError && <span role="alert">{t("ma100.failed")}</span>}
    </div>
  );
}
