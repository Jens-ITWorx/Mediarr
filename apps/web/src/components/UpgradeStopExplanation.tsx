import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { describeUpgradeStop, readUpgradeStopExplanation } from "../lib/acquisition-opt-ins.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

/** FE014: read-only "why upgrades stop (or continue)" for one title; loads only when opened. */
export function UpgradeStopExplanation({ kind, id }: { kind: "movie" | "series"; id: string }) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  const explanation = useQuery({
    queryKey: ["upgrade-stop", kind, id],
    queryFn: async ({ signal }) => readUpgradeStopExplanation(await api<unknown>(`/acquisition/upgrade-stop/${kind}/${encodeURIComponent(id)}`, { signal })),
    enabled: open && session.data?.user.role === "admin",
  });
  if (session.data?.user.role !== "admin") return null;
  return (
    <span className="basis-full text-meta">
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{t("upgradeStopExplain.toggle")}</Button>
      {open && (explanation.isPending ? <span role="status"> {t("common.loading")}</span> : explanation.isError ? (
        <QueryErrorState error={explanation.error} onRetry={() => void explanation.refetch()} code="UPGRADE-STOP" />
      ) : explanation.data.configured.length === 0 ? (
        <span className="block text-ink-2">{t("upgradeStopExplain.none")}</span>
      ) : (
        <span className="block space-y-0.5 text-ink-2">
          {explanation.data.configured.map((entry) => (
            <span key={entry.profileId} className="block">{entry.profileName ?? t("upgradeStopExplain.unknownProfile")}: {describeUpgradeStop(entry.rule)}</span>
          ))}
          <span className="block">
            {t("upgradeStopExplain.result", { items: explanation.data.items, watched: explanation.data.stopped.watched, age: explanation.data.stopped.age })}
          </span>
        </span>
      ))}
    </span>
  );
}
