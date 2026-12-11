import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { StateChip } from "./ui/index.js";

type Outcome =
  | "kept"
  | "unmonitored"
  | "already_unmonitored"
  | "flagged"
  | "on_other_list"
  | "not_in_library";

interface RemovedItem {
  externalKey: string;
  title: string;
  year: number | null;
  absentSince: string | null;
  outcome: Outcome | null;
}

const OUTCOME: Record<Outcome, { key: MessageKey; tone: "neutral" | "warning" | "info" | "success" }> = {
  kept: { key: "st063.outcome.kept", tone: "neutral" },
  unmonitored: { key: "st063.outcome.unmonitored", tone: "info" },
  already_unmonitored: { key: "st063.outcome.alreadyUnmonitored", tone: "neutral" },
  flagged: { key: "st063.outcome.flagged", tone: "warning" },
  on_other_list: { key: "st063.outcome.onOtherList", tone: "success" },
  not_in_library: { key: "st063.outcome.notInLibrary", tone: "neutral" },
};

/** ST063 — titles that left a list and what the list's removal choice did with each; loads when opened. */
export function RemovedListItems({ listId, count }: { listId: string; count: number }) {
  const [open, setOpen] = useState(false);
  const removed = useQuery({
    queryKey: ["import-lists", "removed", listId],
    queryFn: () => api<{ items: RemovedItem[] }>(`/import-lists/${listId}/removed`),
    enabled: open,
  });
  return (
    <details className="mt-2 text-meta" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ink-2">{t("st063.removedSummary", { count })}</summary>
      {open && removed.isPending ? <p role="status">{t("st063.loading")}</p> : null}
      {removed.isError ? <p role="alert">{t("st063.error", { message: removed.error.message })}</p> : null}
      {removed.data ? (
        <ul className="mt-1 grid gap-1">
          {removed.data.items.map((item) => {
            const outcome = item.outcome ? OUTCOME[item.outcome] : null;
            return (
              <li key={item.externalKey} className="flex min-w-0 flex-wrap items-center gap-2">
                <StateChip tone={outcome?.tone ?? "neutral"}>
                  {outcome ? t(outcome.key) : t("st063.outcome.pending")}
                </StateChip>
                <span className="min-w-0 break-words text-ink">
                  {item.year ? `${item.title} (${item.year})` : item.title}
                </span>
                {item.absentSince ? (
                  <span className="text-ink-3">{t("st063.leftAt", { at: formatDateTime(item.absentSince) })}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </details>
  );
}
