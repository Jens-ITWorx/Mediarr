import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import { rootFolderCards, type RootFolderRow } from "../lib/root-folder-cards.js";
import { UiIcon } from "./UiIcon.js";
import { DiskSpaceBar, SectionLabel } from "./ui/index.js";

/**
 * VI069: each root folder as a disk card with its path, free space as a bar and the number of
 * titles placed there. Read-only; an unreadable root says so instead of showing a bar.
 */
export function RootFolderCards() {
  const roots = useQuery({
    queryKey: ["root-folders", "cards"],
    queryFn: ({ signal }) => api<{ rootFolders: RootFolderRow[] }>("/root-folders", { signal }),
    staleTime: 60_000,
  });
  const cards = rootFolderCards(roots.data?.rootFolders ?? []);
  return (
    <section aria-labelledby="root-folder-cards-title" className="min-w-0 rounded-panel border border-rule bg-raised p-3">
      <SectionLabel>
        <span id="root-folder-cards-title">{t("rootCards.title")}</span>
      </SectionLabel>
      {roots.isPending && <p className="mt-2 text-meta text-ink-3">{t("rootCards.loading")}</p>}
      {roots.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {t("rootCards.error")}
        </p>
      )}
      {roots.isSuccess && cards.length === 0 && (
        <p className="mt-2 text-meta text-ink-3">{t("rootCards.none")}</p>
      )}
      {cards.length > 0 && (
        <ul className="mt-2 grid gap-2 sm:grid-cols-2">
          {cards.map((card) => (
            <li key={card.id} className="flex min-w-0 gap-3 rounded-control border border-rule bg-canvas p-3">
              <UiIcon name="hard_drive" className={`text-title ${card.unreadable ? "text-ink-3" : card.low ? "text-warning" : "text-ink-2"}`} />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate text-ui font-medium text-ink">{card.label}</span>
                <span className="break-all text-meta text-ink-3">{card.path}</span>
                {card.unreadable ? (
                  <span className="text-meta text-warning">{t("rootCards.unreadable")}</span>
                ) : (
                  <DiskSpaceBar freeBytes={card.freeBytes} totalBytes={card.totalBytes} />
                )}
                <span className="text-meta text-ink-2">
                  {t("rootCards.titles", { count: formatNumber(card.titleCount) })}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
