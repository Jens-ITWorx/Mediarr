import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { vanishedMessages, type VanishedExplanation } from "../lib/vanished-file.js";
import { Button } from "./ui/index.js";

/**
 * FE080: for a file that disappeared, the likely cause and safe recovery steps. Asked on demand
 * (read-only); it never deletes, moves or re-searches anything by itself.
 */
export function VanishedFileExplanation({ fileId }: { fileId: string }) {
  const [asked, setAsked] = useState(false);
  const explain = useQuery({
    queryKey: ["file-vanished", fileId],
    queryFn: () => api<VanishedExplanation>(`/files/${encodeURIComponent(fileId)}/vanished`),
    enabled: asked,
    retry: false,
  });
  const messages = explain.data ? vanishedMessages(explain.data) : null;
  return (
    <div className="mt-2 text-sm">
      {!asked && (
        <Button variant="ghost" onClick={() => setAsked(true)}>
          {t("uxHealth.vanished.ask")}
        </Button>
      )}
      {asked && explain.isPending && <p role="status">{t("uxHealth.vanished.loading")}</p>}
      {explain.isError && <p role="alert" className="text-danger">{t("uxHealth.vanished.error", { message: explain.error.message })}</p>}
      {explain.data && messages && (
        <section aria-label={t("uxHealth.vanished.region")} className="grid gap-1 rounded-control border border-rule p-2">
          <p className="font-medium">
            {messages.cause ? t(messages.cause) : t("uxHealth.vanished.cause.unknown")}
            {explain.data.at ? ` · ${formatDateTime(explain.data.at)}` : ""}
          </p>
          {messages.steps.length > 0 && (
            <>
              <p className="text-ink-3">{t("uxHealth.vanished.recovery")}</p>
              <ul className="list-disc pl-5 text-ink-2">
                {messages.steps.map((key) => (
                  <li key={key}>{t(key)}</li>
                ))}
              </ul>
            </>
          )}
          <p className="text-meta text-ink-3">{t("uxHealth.vanished.safety")}</p>
        </section>
      )}
    </div>
  );
}
