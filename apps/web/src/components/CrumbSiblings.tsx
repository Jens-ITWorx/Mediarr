import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";

export interface CrumbSibling {
  label: string;
  href: string;
  current: boolean;
}

/**
 * SN061: the small arrow beside a breadcrumb segment opens the other titles of the same maker, so
 * switching between them needs no step back. The list is read only once the menu opens; Escape
 * closes it and returns focus to the arrow.
 */
export function CrumbSiblings({
  label,
  queryKey,
  load,
}: {
  /** accessible name of the arrow, e.g. "Other books by Frank Herbert" */
  label: string;
  queryKey: readonly unknown[];
  load: (signal: AbortSignal) => Promise<CrumbSibling[]>;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDetailsElement>(null);
  const siblings = useQuery({
    queryKey: ["crumb-siblings", ...queryKey],
    enabled: open,
    retry: false,
    staleTime: 60_000,
    queryFn: ({ signal }) => load(signal),
  });
  return (
    <details
      ref={ref}
      className="relative"
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !ref.current?.open) return;
        event.stopPropagation();
        ref.current.open = false;
        ref.current.querySelector("summary")?.focus();
      }}
    >
      <summary
        aria-label={label}
        className="flex h-6 w-6 cursor-pointer list-none items-center justify-center rounded-control hover:bg-interactive hover:text-ink focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden"
      >
        <UiIcon name="expand_more" />
      </summary>
      {open && (
        <div className="absolute left-0 z-30 mt-1 max-h-72 w-64 overflow-y-auto rounded-control border border-rule bg-raised p-1 text-meta shadow-e3">
          {siblings.isPending ? (
            <p role="status" className="px-2 py-1 text-ink-3">{t("crumbSiblings.loading")}</p>
          ) : siblings.isError ? (
            <p className="px-2 py-1 text-ink-3">{t("crumbSiblings.unavailable")}</p>
          ) : siblings.data.filter((item) => !item.current).length === 0 ? (
            <p className="px-2 py-1 text-ink-3">{t("crumbSiblings.none")}</p>
          ) : (
            <ul aria-label={label}>
              {siblings.data.map((item) => (
                <li key={item.href}>
                  {item.current ? (
                    <span aria-current="page" className="block px-2 py-1 text-ink-2">{item.label}</span>
                  ) : (
                    <Link
                      to={item.href}
                      onClick={() => { if (ref.current) ref.current.open = false; }}
                      className="block rounded-control px-2 py-1 text-ink hover:bg-interactive"
                    >
                      {item.label}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </details>
  );
}
