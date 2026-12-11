import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { loginAttemptLabel, type LoginAttempt } from "../lib/login-attempts.js";
import { StateChip } from "./ui/index.js";

/**
 * ST093: failed sign-ins of the last 24 hours per address, per address and name, and per account,
 * with any lock still in force. Read only; loads when opened.
 */
export function LoginAttemptsPanel() {
  const [open, setOpen] = useState(false);
  const attempts = useQuery({
    queryKey: ["security", "login-attempts"],
    queryFn: () => api<{ attempts: LoginAttempt[] }>("/security/login-attempts"),
    enabled: open,
    retry: false,
  });
  return (
    <details
      className="rounded-panel border border-rule bg-raised p-3 text-ui"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("st093.title")}</summary>
      <section aria-label={t("st093.title")} className="mt-2 grid gap-2">
        <p className="text-meta text-ink-3">{t("st093.description")}</p>
        {attempts.isPending && open && <p role="status">{t("st093.loading")}</p>}
        {attempts.isError && <p role="alert" className="text-danger">{t("st093.error")}</p>}
        {attempts.data && attempts.data.attempts.length === 0 && <p className="text-ink-3">{t("st093.empty")}</p>}
        {attempts.data && attempts.data.attempts.length > 0 && (
          <ul className="grid gap-1">
            {attempts.data.attempts.map((row) => (
              <li
                key={`${row.scope}:${row.ip ?? ""}:${row.username ?? ""}`}
                className="flex flex-wrap items-center gap-2 border-b border-rule pb-1 last:border-0"
              >
                <span className="font-medium">{loginAttemptLabel(row)}</span>
                <span className="text-meta text-ink-2">
                  {t("st093.failures", { count: row.failures, at: formatDateTime(row.lastAttemptAt) })}
                </span>
                {row.lockedUntil && (
                  <StateChip tone="danger">{t("st093.lockedUntil", { until: formatDateTime(row.lockedUntil) })}</StateChip>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </details>
  );
}
