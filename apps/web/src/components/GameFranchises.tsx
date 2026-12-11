import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { franchiseNotes, type FranchiseOverview } from "../lib/game-franchises.js";
import { t } from "../i18n/messages.js";

/**
 * OM101: your games grouped by IGDB franchise across platforms. Built only from reviewed IGDB
 * matches; loads when opened.
 */
export function GameFranchises() {
  const [open, setOpen] = useState(false);
  const overview = useQuery({
    queryKey: ["games", "franchises"],
    queryFn: ({ signal }) => api<FranchiseOverview>("/games/franchises", { signal }),
    enabled: open,
    staleTime: 60_000,
  });
  const data = overview.data;
  return (
    <details className="mt-2 rounded-panel border border-rule p-3 text-meta" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-medium text-ink">{t("gameFranchises.heading")}</summary>
      <div className="mt-2 grid gap-3">
        {overview.isPending && open && <p role="status" className="text-ink-3">{t("gameFranchises.loading")}</p>}
        {overview.isError && <p role="alert" className="text-danger">{overview.error.message}</p>}
        {data && data.groups.length === 0 && <p className="text-ink-2">{t("gameFranchises.none")}</p>}
        {data && data.groups.length > 0 && (
          <ul aria-label={t("gameFranchises.heading")} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data.groups.map((group) => (
              <li key={group.name} className="rounded-control border border-rule p-2">
                <p className="font-semibold text-ink">{group.name}</p>
                <p className="text-ink-3">
                  {t("gameFranchises.counts", { games: group.games.length, platforms: group.platforms.join(", ") })}
                </p>
                <ul className="mt-1 grid gap-0.5">
                  {group.games.map((game) => (
                    <li key={`${group.name}-${game.id}`} className="flex flex-wrap justify-between gap-2">
                      <Link to="/games/$id" params={{ id: game.id }} className="min-w-0 break-words text-accent underline underline-offset-2">
                        {game.title}
                      </Link>
                      <span className="shrink-0 text-ink-3">
                        {[game.platform, game.year].filter((value) => value !== null && value !== "").join(" · ")}
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
        {data && franchiseNotes(data).map((note) => (
          <p key={note.key} className="text-ink-3">{t(note.key, { count: note.count })}</p>
        ))}
      </div>
    </details>
  );
}
