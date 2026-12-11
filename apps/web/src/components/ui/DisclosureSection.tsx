import { useState, type ReactNode } from "react";
import { UiIcon } from "../UiIcon.js";

/**
 * Calm, hairline-ruled progressive disclosure container in the Mediarr "Projector & Ledger" visual language.
 * Children mount lazily on first open so closed diagnostic/history panels add zero visual noise
 * and do not trigger unnecessary background queries on ordinary page visits.
 */
export function DisclosureSection({
  title,
  hint,
  badge,
  defaultOpen = false,
  className = "mt-4",
  children,
}: {
  title: string;
  hint?: string;
  badge?: string | number | null;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className={`group/disc rounded-panel border border-rule bg-raised/40 ${className}`}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-10">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <span className="text-ui font-semibold text-ink">{title}</span>
          {badge != null && badge !== "" && (
            <span className="rounded-control bg-interactive px-1.5 py-0.5 text-label font-medium tabular-nums text-ink-2">
              {badge}
            </span>
          )}
          {hint && <span className="text-meta text-ink-3">{hint}</span>}
        </span>
        <UiIcon
          name="expand_more"
          className="shrink-0 text-ink-3 transition-transform group-open/disc:rotate-180 motion-reduce:transition-none"
        />
      </summary>
      {open ? <div className="space-y-5 border-t border-rule px-4 py-4">{children}</div> : null}
    </details>
  );
}
