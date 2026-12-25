import { useState, type ReactNode } from "react";
import { t } from "../i18n/messages.js";

/**
 * AU-E01: the version setting, its quality list, language evidence and upgrade protection used to
 * fill the top of every movie and series page, ahead of the summary and the main actions. They are
 * reference material for an administrator, so they live in one closed section under the hero and are
 * only read when it is opened (nothing is fetched for a page visit that never opens it).
 */
export function DetailVersionSection({ summary, children }: { summary?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="mt-6 border-t border-rule"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex min-h-11 cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-1 py-3">
        <span className="text-ui text-ink">{t("detailVersion.title")}</span>
        <span className="text-meta text-ink-3">{summary ?? t("detailVersion.hint")}</span>
      </summary>
      {open ? <div className="space-y-5 pb-6 pt-2">{children}</div> : null}
    </details>
  );
}
