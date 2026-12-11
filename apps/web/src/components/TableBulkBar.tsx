import { useState, type ReactNode } from "react";
import { formatNumber } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { selectionState, type TableBulkOutcome } from "../lib/table-bulk.js";
import { t } from "../i18n/messages.js";
import { ReviewCheckbox } from "./ReviewCheckbox.js";
import { Button } from "./ui/index.js";

/** One row's selection box; the label names the row for screen readers only. */
export function BulkRowCheckbox({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <ReviewCheckbox
      checked={checked}
      onChange={onChange}
      label={label}
      className="[&>span]:sr-only"
      {...(disabled !== undefined ? { disabled } : {})}
    />
  );
}

/** Header box: select or clear every visible row. */
export function BulkAllCheckbox({
  visibleIds,
  selected,
  onChange,
}: {
  visibleIds: readonly string[];
  selected: ReadonlySet<string>;
  onChange: (ids: string[]) => void;
}) {
  const state = selectionState(visibleIds, selected);
  return (
    <BulkRowCheckbox
      checked={state === "all" && visibleIds.length > 0}
      label={t("tableBulk.selectAll", { count: visibleIds.length })}
      disabled={visibleIds.length === 0}
      onChange={(checked) => onChange(checked ? [...visibleIds] : [])}
    />
  );
}

export interface TableBulkAction {
  key: string;
  label: string;
  run: () => Promise<TableBulkOutcome>;
  disabled?: boolean;
}

/**
 * OM123 — the bar above a library table: how many rows are selected, the bulk actions, and the
 * outcome in counts. Under Observe the actions are disabled and the bar says why; a refusal that
 * arrives mid-batch is reported as such, with the items that were not attempted.
 */
export function TableBulkBar({
  label,
  selectedCount,
  onClear,
  actions,
  extra,
  isAdmin,
}: {
  label: string;
  selectedCount: number;
  onClear: () => void;
  actions: TableBulkAction[];
  extra?: ReactNode;
  isAdmin: boolean;
}) {
  const mode = useObserveMode({ enabled: isAdmin && selectedCount > 0 });
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<TableBulkOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!isAdmin || (selectedCount === 0 && !outcome)) return null;
  const observing = mode.observing;
  const disabled = busy !== null || !mode.mutationsAllowed || selectedCount === 0;
  return (
    <section
      aria-label={label}
      className="sticky top-[var(--app-header-height,0px)] z-10 grid gap-1.5 border-y border-rule bg-raised px-3 py-2 text-meta"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span role="status" className="font-medium">
          {t("tableBulk.selected", { count: formatNumber(selectedCount) })}
        </span>
        {actions.map((action) => (
          <Button
            key={action.key}
            variant="secondary"
            disabled={disabled || action.disabled}
            onClick={async () => {
              setBusy(action.key);
              setError(null);
              setOutcome(null);
              try {
                setOutcome(await action.run());
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : t("common.error"));
              } finally {
                setBusy(null);
              }
            }}
          >
            {busy === action.key ? t("tableBulk.working") : action.label}
          </Button>
        ))}
        {extra}
        <Button variant="ghost" disabled={busy !== null} onClick={() => { setOutcome(null); onClear(); }}>
          {t("tableBulk.clear")}
        </Button>
      </div>
      {observing && <p className="text-warning">{t("tableBulk.observe")}</p>}
      {outcome && (
        <p role="status" className={outcome.observeBlocked || outcome.failed ? "text-warning" : "text-ink-2"}>
          {t("tableBulk.outcome", {
            succeeded: outcome.succeeded,
            requested: outcome.requested,
            failed: outcome.failed,
          })}
          {outcome.observeBlocked ? ` ${t("tableBulk.observeStopped", { count: outcome.blocked })}` : ""}
        </p>
      )}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </section>
  );
}
