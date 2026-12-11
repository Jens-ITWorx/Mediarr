import {
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  useEffectEvent,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { NestedDialogFooterContext } from "./nested-dialog-footer.js";
import { t } from "../i18n/messages.js";
import { useSystemBackClose } from "../lib/system-back.js";
import { toast } from "./ToastHost.js";

/**
 * Shared focused workflow surface for Add / Subscribe / Import operations. Library pages keep their
 * toolbar dense; the multi-step work happens here without inventing a separate layout per domain.
 */
export function WorkspaceDialog({
  open,
  onClose,
  title,
  description,
  children,
  width = "3xl",
  closeDisabled = false,
  footer,
  footerActive = false,
  nestedFooter = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string | undefined;
  children: ReactNode;
  width?: "lg" | "xl" | "2xl" | "3xl" | "4xl";
  closeDisabled?: boolean;
  /** Optional real controls; submit buttons retain their form via an explicit form attribute. */
  footer?: ReactNode;
  footerActive?: boolean;
  /** Opt-in host for the single nested Music desired-settings editor. */
  nestedFooter?: boolean;
}) {
  const mobile = useSyncExternalStore(
    (listener) => {
      const query = window.matchMedia("(max-width: 639px)");
      query.addEventListener("change", listener);
      return () => query.removeEventListener("change", listener);
    },
    () => window.matchMedia("(max-width: 639px)").matches,
    () => false
  );
  const [nestedHost, setNestedHost] = useState<HTMLDivElement | null>(null);
  const [nestedActive, setNestedActive] = useState(false);
  const nested = useMemo(
    () => ({ host: nestedHost, mobile, setActive: setNestedActive }),
    [nestedHost, mobile]
  );
  const pinnedNested = nestedFooter && mobile && nestedActive;
  const pinnedFooter = (mobile && footerActive && footer != null) || pinnedNested;
  const titleId = useId();
  const descriptionId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const requestClose = () => {
    if (closeDisabled) return;
    const dirty = dialogRef.current?.querySelector<HTMLElement>('[data-dirty-form="true"]');
    if (dirty) {
      toast({
        title: t(
          dirty.dataset.dirtyBusy === "true"
            ? "settingsPanels.uncertain"
            : "settingsPanels.finishFirst"
        ),
        tone: "info",
      });
      return;
    }
    onClose();
  };
  const closeFromKeyboard = useEffectEvent(() => {
    requestClose();
  });
  // MA058/SN065: the phone's back gesture closes the dialog instead of leaving the page.
  useSystemBackClose(open, requestClose, !closeDisabled);
  // Restore focus in the closing commit, before dialog removal can be observed or painted.
  useLayoutEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      const modals = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (!dialog || modals.item(modals.length - 1) !== dialog || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeFromKeyboard();
      } else if (event.key === "Tab") {
        const controls = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'
          )
        ).filter(
          (control) =>
            control.tabIndex >= 0 &&
            !control.matches(":disabled") &&
            !control.closest("[inert]") &&
            control.getClientRects().length > 0 &&
            getComputedStyle(control).visibility !== "hidden"
        );
        const first = controls[0];
        const last = controls.at(-1);
        if (!first || !last) {
          event.preventDefault();
          dialog.focus();
        } else if (
          !dialog.contains(document.activeElement) ||
          (event.shiftKey ? document.activeElement === first : document.activeElement === last)
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const initialFocus = requestAnimationFrame(() => {
      if (!dialogRef.current?.contains(document.activeElement)) closeRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(initialFocus);
      window.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, [open, titleId]);

  if (!open) return null;
  const widthClass = {
    lg: "max-w-lg",
    xl: "max-w-xl",
    "2xl": "max-w-2xl",
    "3xl": "max-w-3xl",
    "4xl": "max-w-4xl",
  }[width];

  return (
    <div
      // Arrives instead of popping: the dimming fades in and the panel rises 8 px at full opacity, so its
      // text never reads at half contrast (no travel with reduced motion).
      className="fixed inset-x-0 top-0 bottom-[var(--keyboard-inset,0px)] z-[80] grid place-items-start overflow-y-auto bg-[rgb(5_7_10/0.6)] p-3 pt-[8vh] backdrop-blur-[6px] transition-[background-color] duration-(--dur-base) ease-(--ease-enter) starting:bg-transparent sm:p-6"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) requestClose();
      }}
    >
      <section
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        className={`mx-auto w-full ${widthClass} ${pinnedFooter ? "flex max-h-[calc(100dvh_-_var(--keyboard-inset,0px)_-_12vh)] flex-col" : ""} overflow-hidden rounded-sheet bg-overlay shadow-e4 transition-[translate,scale] duration-(--dur-base) ease-(--ease-enter) starting:translate-y-(--motion-rise) starting:scale-[0.98]`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-rule px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-title font-semibold">
              {title}
            </h2>
            {description ? <p id={descriptionId} className="mt-0.5 text-meta text-ink-3">{description}</p> : null}
          </div>
          <button
            ref={closeRef}
            type="button"
            aria-label={t("workspaceDialog.close2", { title })}
            disabled={closeDisabled}
            onClick={requestClose}
            className="min-h-11 rounded-control px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
          >
            {t("workspaceDialog.close")}
          </button>
        </div>
        <div
          tabIndex={pinnedFooter ? 0 : undefined}
          className={
            pinnedFooter
              ? "min-h-0 flex-1 scroll-pb-4 overflow-y-auto p-4"
              : "max-h-[min(80vh,calc(100dvh_-_var(--keyboard-inset,0px)_-_9rem))] scroll-pb-20 overflow-y-auto p-4"
          }
        >
          {nestedFooter ? (
            <NestedDialogFooterContext.Provider value={nested}>
              {children}
            </NestedDialogFooterContext.Provider>
          ) : (
            children
          )}
          {!pinnedFooter && footer}
        </div>
        {pinnedFooter && footer != null && (
          <div className="shrink-0 border-t border-rule p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">
            {footer}
          </div>
        )}
        {nestedFooter && (
          <div
            ref={setNestedHost}
            className={
              pinnedNested
                ? "shrink-0 border-t border-rule p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]"
                : "hidden"
            }
          />
        )}
      </section>
    </div>
  );
}
