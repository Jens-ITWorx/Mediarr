import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * ST007: under a field that differs from Mediarr's shipped default — a dot, "Default: X" and a
 * Reset action that puts the default back into the form (saving stays the caller's own step).
 */
export function DefaultDeviation({
  standard,
  onReset,
  disabled,
  fieldLabel,
}: {
  /** the default, already formatted for people */
  standard: string;
  onReset?: (() => void) | undefined;
  disabled?: boolean;
  fieldLabel: string;
}) {
  return (
    <p className="mt-1 flex flex-wrap items-center gap-2 text-meta text-ink-2">
      <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full bg-accent" />
      <span>
        <span className="sr-only">{t("st007.changed", { field: fieldLabel })} </span>
        {t("st007.standard", { value: standard })}
      </span>
      {onReset && (
        <Button
          type="button"
          variant="ghost"
          disabled={disabled}
          aria-label={t("st007.resetLabel", { field: fieldLabel })}
          onClick={onReset}
          className="min-h-8 px-2 py-0.5"
        >
          {t("st007.reset")}
        </Button>
      )}
    </p>
  );
}
