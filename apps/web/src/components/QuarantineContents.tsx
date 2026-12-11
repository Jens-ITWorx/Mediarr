import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { quarantineBytesText, quarantineStateText, type QuarantineContentsView } from "../lib/quarantine-contents.js";
import { Button } from "./ui/index.js";

/**
 * OP083 — look before releasing: the quarantined file's current state, what its leading bytes are,
 * and the other files of the same payload. Read-only; fetched only when opened.
 */
export function QuarantineContents({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = useState(false);
  const contents = useQuery({
    queryKey: ["quarantine-contents", id],
    queryFn: ({ signal }) => api<QuarantineContentsView>(`/recovery/quarantine/${encodeURIComponent(id)}/contents`, { signal }),
    enabled: open,
  });
  return (
    <div className="mt-1">
      <Button
        variant="ghost"
        aria-expanded={open}
        aria-label={t("quarantineContents.toggleFor", { name })}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? t("quarantineContents.hide") : t("quarantineContents.show")}
      </Button>
      {open && (
        <div role="region" aria-label={t("quarantineContents.toggleFor", { name })} className="mt-1 space-y-1 rounded-control border border-rule bg-raised p-2">
          {contents.isPending ? (
            <p className="text-ink-3">{t("quarantineContents.loading")}</p>
          ) : contents.isError ? (
            <p className="text-danger">{t("quarantineContents.unavailable")}</p>
          ) : (
            <>
              <p className={quarantineStateText(contents.data.state).warning ? "text-warning" : "text-ink-2"}>
                {quarantineStateText(contents.data.state).text}
                {contents.data.sizeBytes != null ? ` · ${formatBytes(contents.data.sizeBytes)}` : ""}
              </p>
              {quarantineBytesText(contents.data) && <p className="text-ink-2">{quarantineBytesText(contents.data)}</p>}
              {contents.data.payload.length > 0 && (
                <>
                  <p className="text-ink-3">{t("quarantineContents.payload", { count: contents.data.payload.length })}</p>
                  <ul className="space-y-0.5">
                    {contents.data.payload.map((file) => (
                      <li key={file.id} className="break-all text-ink-2">
                        {file.name} · {formatBytes(file.sizeBytes)} · {file.classification}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <p className="text-ink-3">{t("quarantineContents.note")}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
