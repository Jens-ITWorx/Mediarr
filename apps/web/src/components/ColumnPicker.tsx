import type { ColumnDefinition } from "../lib/column-set.js";
import { t } from "../i18n/messages.js";

/** Show or hide a table's optional columns. */
export function ColumnPicker({
  columns,
  visible,
  onToggle,
}: {
  columns: readonly ColumnDefinition[];
  visible: Set<string>;
  onToggle: (id: string, visible: boolean) => void;
}) {
  return (
    <details className="mb-2 text-meta">
      <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("columnPicker.columns")}</summary>
      <fieldset className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
        <legend className="sr-only">{t("columnPicker.visibleColumns")}</legend>
        {columns.map((column) => (
          <label key={column.id} className="flex min-h-11 items-center gap-1.5 md:min-h-0">
            <input
              type="checkbox"
              checked={visible.has(column.id)}
              disabled={column.required}
              onChange={(event) => onToggle(column.id, event.target.checked)}
              className="h-4 w-4 accent-[var(--color-accent)]"
            />
            {column.label}
          </label>
        ))}
      </fieldset>
    </details>
  );
}
