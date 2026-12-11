import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { t, type MessageKey } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDate } from "../lib/format.js";
import { isOldSecret, replaceTarget, type SecretAge } from "../lib/secret-ages.js";
import { StateChip } from "./ui/index.js";

const KIND_LABEL: Record<SecretAge["kind"], MessageKey> = {
  indexer: "uxHealth.secrets.kind.indexer",
  "download-client": "uxHealth.secrets.kind.client",
  integration: "uxHealth.secrets.kind.integration",
};

/**
 * ST092: how old each stored indexer, client and integration secret is, with a link to replace
 * it. Only dates come back from the server; the values are never shown. Loads when opened.
 */
export function SecretAgesPanel() {
  const [open, setOpen] = useState(false);
  const ages = useQuery({
    queryKey: ["security", "secret-ages"],
    queryFn: () => api<{ trackingSince: string | null; secrets: SecretAge[] }>("/security/secret-ages"),
    enabled: open,
    retry: false,
  });
  return (
    <details
      className="rounded-panel border border-rule bg-raised p-3 text-ui"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("uxHealth.secrets.title")}</summary>
      <section aria-label={t("uxHealth.secrets.title")} className="mt-2 grid gap-2">
        <p className="text-meta text-ink-3">{t("uxHealth.secrets.description")}</p>
        {ages.isPending && open && <p role="status">{t("uxHealth.secrets.loading")}</p>}
        {ages.isError && <p role="alert" className="text-danger">{t("uxHealth.secrets.error", { message: ages.error.message })}</p>}
        {ages.data && ages.data.secrets.length === 0 && <p className="text-ink-3">{t("uxHealth.secrets.empty")}</p>}
        {ages.data && ages.data.secrets.length > 0 && (
          <ul className="grid gap-1">
            {ages.data.secrets.map((secret) => {
              const target = replaceTarget(secret.kind);
              return (
                <li key={`${secret.kind}:${secret.id}`} className="flex flex-wrap items-center gap-2 border-b border-rule pb-1 last:border-0">
                  <span className="font-medium">{secret.name}</span>
                  <span className="text-meta text-ink-3">{t(KIND_LABEL[secret.kind])}</span>
                  <span className="text-meta text-ink-2">
                    {secret.precision === "exact" && secret.setAt
                      ? t("uxHealth.secrets.exact", { date: formatDate(secret.setAt), days: secret.ageDays })
                      : t("uxHealth.secrets.range", { from: formatDate(secret.earliest), to: formatDate(secret.latest), days: secret.ageDays })}
                  </span>
                  {isOldSecret(secret) && <StateChip tone="warning">{t("uxHealth.secrets.old")}</StateChip>}
                  <Link
                    to={target.to}
                    {...(target.hash ? { hash: target.hash } : {})}
                    className="text-meta text-accent underline hover:opacity-90"
                    aria-label={t("uxHealth.secrets.replaceFor", { name: secret.name })}
                  >
                    {t("uxHealth.secrets.replace")}
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </details>
  );
}
