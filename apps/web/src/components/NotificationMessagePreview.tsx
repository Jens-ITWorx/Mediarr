import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { parseNotificationPreview, type NotificationPreviewShape } from "../lib/notification-preview.js";
import { t } from "../i18n/messages.js";

function PreviewBody({ preview }: { preview: NotificationPreviewShape }) {
  if (preview.format === "json")
    return <pre className="overflow-x-auto whitespace-pre-wrap break-all text-meta text-ink-2">{preview.text}</pre>;
  if (preview.format === "email")
    return (
      <div className="text-meta">
        <p className="text-ink-3">
          {t("st083.subject")} <span className="text-ink">{preview.title}</span>
        </p>
        <p className="mt-1 whitespace-pre-wrap break-words text-ink-2">{preview.text}</p>
      </div>
    );
  return (
    <div className={`text-meta ${preview.format === "embed" ? "border-l-4 border-info pl-2" : ""}`}>
      {preview.title ? <p className="font-semibold text-ink">{preview.title}</p> : null}
      <p className="whitespace-pre-wrap break-words text-ink-2">{preview.text}</p>
      {preview.link ? (
        <p className="mt-0.5 break-all text-ink-3">{t("st083.opens", { link: preview.link })}</p>
      ) : null}
    </div>
  );
}

/**
 * ST083: for one target, how each event (grabbed, completed, imported, failed) would arrive, built
 * on the server from the real event texts and the service's own field mapping. Loaded on open.
 */
export function NotificationMessagePreview({ targetId, targetName }: { targetId: string; targetName: string }) {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["notification-preview", targetId],
    enabled: open,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const parsed = parseNotificationPreview(
        await api<unknown>(`/notifications/targets/${encodeURIComponent(targetId)}/preview`, { signal })
      );
      if (!parsed) throw new Error(t("st083.invalid"));
      return parsed;
    },
  });
  return (
    <details className="mb-3 text-ui" onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("st083.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("st083.description")}</p>
      {query.isPending && open ? (
        <p role="status" className="mt-2 text-meta text-ink-3">
          {t("st083.loading")}
        </p>
      ) : null}
      {query.isError ? (
        <p role="alert" className="mt-2 text-danger">
          {query.error.message}
        </p>
      ) : null}
      {query.data ? (
        <>
          {!query.data.publicUrlConfigured ? <p className="mt-1 text-meta text-ink-3">{t("st083.noPublicUrl")}</p> : null}
          <ul className="mt-2 grid gap-2" aria-label={t("st083.listLabel", { name: targetName })}>
            {query.data.previews.map((item) => (
              <li key={item.eventClass} className="rounded-control border border-rule bg-canvas p-3">
                <p className="text-label uppercase tracking-label text-ink-3">{item.label}</p>
                <div className="mt-1">
                  {item.preview ? <PreviewBody preview={item.preview} /> : <p className="text-meta text-ink-3">{t("st083.unsupported")}</p>}
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </details>
  );
}
