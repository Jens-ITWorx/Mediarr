import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { readVideoRecentUpgrades } from "../lib/video-upgrade-history.js";
import {
  UPGRADE_NOTICE_STORAGE_KEY,
  freshUpgrades,
  upgradeNoticeSeenMark,
  upgradeNoticeSubject,
} from "../lib/upgrade-notice.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

function readLastSeen(): string | null {
  try {
    return window.localStorage.getItem(UPGRADE_NOTICE_STORAGE_KEY);
  } catch {
    return null;
  }
}
function writeLastSeen(value: string) {
  try {
    window.localStorage.setItem(UPGRADE_NOTICE_STORAGE_KEY, value);
  } catch {
    /* storage blocked: the notice simply returns next time */
  }
}

/**
 * FS074: a calm line per recorded upgrade imported since you last looked, with old and new
 * quality ("Dune is now 2160p Remux, was 1080p WEB-DL"). Dismissing remembers it in this browser.
 */
export function UpgradeSuccessNotice() {
  const [lastSeen, setLastSeen] = useState<string | null>(() => readLastSeen());
  const recent = (kind: "movie" | "series") => ({
    queryKey: ["upgrade-notice", kind],
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      readVideoRecentUpgrades(
        await api<unknown>(`/library/recent-upgrades?${new URLSearchParams({ kind, days: "7", limit: "10" })}`, { signal }),
        kind,
        "",
        null
      ),
    staleTime: 60_000,
    retry: false,
  });
  const movies = useQuery(recent("movie"));
  const series = useQuery(recent("series"));
  const items = freshUpgrades([movies.data, series.data], lastSeen, Date.now());
  if (items.length === 0) return null;
  return (
    <section
      aria-label={t("upgradeNotice.region")}
      className="mt-3 flex flex-wrap items-start justify-between gap-3 rounded-panel border border-rule bg-raised px-4 py-3 text-meta"
    >
      <ul className="grid gap-1">
        {items.map((item) => (
          <li key={item.id} className="text-ink-2">
            <Link
              to={item.kind === "movie" ? "/movie/$id" : "/series/$id"}
              params={{ id: item.parentId }}
              className="font-medium text-ink underline decoration-rule-strong underline-offset-2 hover:decoration-accent"
            >
              {upgradeNoticeSubject(item)}
            </Link>{" "}
            {t("upgradeNotice.line", { after: item.after, before: item.before })}
          </li>
        ))}
      </ul>
      <Button
        variant="ghost"
        onClick={() => {
          const mark = upgradeNoticeSeenMark(items);
          if (!mark) return;
          writeLastSeen(mark);
          setLastSeen(mark);
        }}
      >
        {t("upgradeNotice.dismiss")}
      </Button>
    </section>
  );
}
