import { useId, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { Button, TextInput } from "./ui/index.js";

/**
 * ST122: after this app's settings were applied, copy its grab/import history as read-only history
 * on each title. The API key is sent once for this read and never kept.
 */
export function ArrHistoryImport({ previewReportId }: { previewReportId: string }) {
  const [apiKey, setApiKey] = useState("");
  const id = useId();
  const run = useMutation({
    mutationFn: (key: string) =>
      api<{ read: number; stored: number; complete: boolean }>("/migration/arr/history/import", {
        method: "POST",
        body: JSON.stringify({ reportId: previewReportId, apiKey: key }),
      }),
    onSettled: () => setApiKey(""),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (apiKey) run.mutate(apiKey);
  };
  return (
    <form onSubmit={submit} className="mt-3 space-y-2">
      <p className="text-meta text-ink-2">{t("st122.intro")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="text-meta text-ink-2">
          {t("st122.apiKey")}
        </label>
        <TextInput id={id} type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
        <Button type="submit" disabled={!apiKey || run.isPending}>
          {run.isPending ? t("st122.running") : t("st122.import")}
        </Button>
      </div>
      {run.data && (
        <p role="status" className="text-meta text-ink-2">
          {t(run.data.complete ? "st122.done" : "st122.partial", { read: run.data.read, stored: run.data.stored })}
        </p>
      )}
      {run.isError && (
        <p role="alert" className="text-meta text-danger">
          {run.error.message}
        </p>
      )}
    </form>
  );
}

interface ArrHistoryEvent {
  app: string;
  eventType: string;
  title: string;
  occurredAt: string;
  quality: string | null;
  indexer: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
}

const episodeLabel = (event: ArrHistoryEvent): string =>
  event.seasonNumber !== null && event.episodeNumber !== null
    ? `S${String(event.seasonNumber).padStart(2, "0")}E${String(event.episodeNumber).padStart(2, "0")} · `
    : "";

/** ST122: the imported Radarr/Sonarr history of one title, read only and loaded when opened. */
export function ArrHistoryPanel({
  kind,
  id,
  formatDateTime,
}: {
  kind: "movie" | "series";
  id: string;
  formatDateTime: (iso: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<ArrHistoryEvent[] | null>(null);
  const [failed, setFailed] = useState(false);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && events === null)
      void api<{ events: ArrHistoryEvent[] }>(`/${kind === "movie" ? "movies" : "series"}/${encodeURIComponent(id)}/arr-history`)
        .then((data) => setEvents(data.events))
        .catch(() => setFailed(true));
  };
  return (
    <section className="mt-4">
      <Button variant="ghost" aria-expanded={open} onClick={toggle}>
        {t("st122.panelTitle")}
      </Button>
      {open && (
        <div className="mt-2 text-meta">
          {failed ? (
            <p role="alert" className="text-danger">
              {t("st122.loadFailed")}
            </p>
          ) : events === null ? (
            <p className="text-ink-3">{t("st122.loading")}</p>
          ) : events.length === 0 ? (
            <p className="text-ink-3">{t("st122.empty")}</p>
          ) : (
            <ul className="space-y-1">
              {events.map((event, index) => (
                <li key={`${event.occurredAt}-${index}`} className="break-words text-ink-2">
                  <span className="text-ink-3">{formatDateTime(event.occurredAt)}</span> · {episodeLabel(event)}
                  {event.eventType} · {event.title}
                  {event.quality ? ` · ${event.quality}` : ""}
                  {event.indexer ? ` · ${event.indexer}` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
