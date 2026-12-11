import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { liveCalendarFeedLinks, type ApiTokenRow } from "../lib/api-token-metadata.js";
import { formatDateTime } from "../lib/format.js";
import { Button } from "./ui/index.js";

/**
 * FE121: the calendar feed links that still work, with a way to revoke one. Read only when opened
 * (no request on page load). Values are never shown again; revoking goes through the existing
 * guarded token route, so under Observe it is refused and the reason is shown.
 */
function FeedLinkList() {
  const qc = useQueryClient();
  const links = useQuery({
    queryKey: ["calendar-feed-links"],
    queryFn: async () => liveCalendarFeedLinks((await api<{ tokens: ApiTokenRow[] }>("/tokens")).tokens),
    retry: false,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`/tokens/${encodeURIComponent(id)}/revoke`, { method: "POST" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["calendar-feed-links"] }),
  });
  if (links.isPending) return <p className="mt-2 text-meta text-ink-3">{t("calendarFeedLinks.loading")}</p>;
  if (links.isError) return <p role="alert" className="mt-2 text-meta text-danger">{t("calendarFeedLinks.loadFailed")}</p>;
  if (links.data.length === 0) return <p className="mt-2 text-meta text-ink-3">{t("calendarFeedLinks.none")}</p>;
  return (
    <>
      {revoke.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {(revoke.error as { apiError?: { code?: string } }).apiError?.code === "EFFECT_DENIED"
            ? t("calendarFeedLinks.observe")
            : revoke.error.message}
        </p>
      )}
      <ul className="mt-2 divide-y divide-rule">
        {links.data.map((link) => (
          <li key={link.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="min-w-0 text-meta text-ink-2">
              {t("calendarFeedLinks.row", {
                created: formatDateTime(link.createdAt),
                expires: link.expiresAt ? formatDateTime(link.expiresAt) : t("calendarFeedLinks.noExpiry"),
                used: link.lastUsedAt ? formatDateTime(link.lastUsedAt) : t("calendarFeedLinks.neverUsed"),
              })}
            </span>
            <Button variant="secondary" disabled={revoke.isPending} onClick={() => revoke.mutate(link.id)}>
              {t("calendarFeedLinks.revoke")}
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function CalendarFeedLinks() {
  const [open, setOpen] = useState(false);
  return (
    <details className="mt-3 text-ui" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("calendarFeedLinks.summary")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("calendarFeedLinks.hint")}</p>
      {open && <FeedLinkList />}
    </details>
  );
}
