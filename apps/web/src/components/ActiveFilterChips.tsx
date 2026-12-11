import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";

export interface ActiveFilter {
  /** Stable id, for React keys and test hooks. */
  id: string;
  /** What the chip says, for example "Formaat: EPUB". */
  label: string;
  onClear: () => void;
}

/** Turn an optional filter into a chip only when it narrows the list. */
export function activeFilter(
  id: string,
  active: boolean,
  label: string,
  onClear: () => void,
): ActiveFilter | null {
  return active ? { id, label, onClear } : null;
}

/**
 * The filters that narrow a library right now, each removable on its own, plus Clear all. Renders
 * nothing when no filter is active, so an unfiltered library keeps its compact toolbar.
 */
export function ActiveFilterChips({ filters }: { filters: readonly (ActiveFilter | null)[] }) {
  const active = filters.filter((filter): filter is ActiveFilter => filter !== null);
  if (active.length === 0) return null;
  return (
    <div
      role="group"
      aria-label={t("library.filters.active")}
      data-field="active-filters"
      className="flex flex-wrap items-center gap-1.5 pt-2"
    >
      {active.map((filter) => (
        <Button
          key={filter.id}
          variant="secondary"
          data-filter={filter.id}
          onClick={filter.onClear}
          aria-label={t("library.filters.remove", { label: filter.label })}
          className="gap-1 bg-interactive px-2.5 text-meta md:min-h-7 md:py-0.5"
        >
          <span>{filter.label}</span>
          <UiIcon name="close" className="text-meta" />
        </Button>
      ))}
      {active.length > 1 && (
        <Button
          variant="ghost"
          data-filter="all"
          onClick={() => {
            for (const filter of active) filter.onClear();
          }}
          className="px-2 text-meta text-ink-3 underline-offset-2 hover:underline md:min-h-7 md:py-0.5"
        >
          {t("library.filters.clear")}
        </Button>
      )}
    </div>
  );
}
