import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";
import { Button, PosterThumb } from "./ui/index.js";

/**
 * Short confirmation of something the person just did ("Dune toegevoegd"). A toast is never the
 * only record of anything important: state still shows on the page and in Activiteit. At most
 * three ordinary notices are kept; those expire after a few seconds and pause on hover/focus.
 * A notice offering an action stays until used or dismissed.
 */
export interface Toast {
  id: number;
  title: string;
  detail?: string | undefined;
  tone: "success" | "info" | "danger";
  action?: { label: string; run: () => void } | undefined;
  /** VI085: the title's poster (Mediarr's own artwork route), shown instead of the tone icon */
  posterUrl?: string | undefined;
  /** the ref the poster belongs to, for the typographic fallback */
  resourceRef?: string | undefined;
}

const LIFETIME_MS = 5000;
/** An offered action remains reachable until the person acts or dismisses it. */
export function toastLifetime(item: Pick<Toast, "action">): number | null {
  return item.action ? null : LIFETIME_MS;
}
const MAX_VISIBLE = 3;
let toasts: readonly Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export function toast(input: Omit<Toast, "id" | "tone"> & { tone?: Toast["tone"] }): number {
  const id = nextId++;
  const next: Toast = { ...input, tone: input.tone ?? "success", id };
  const candidates = [...toasts, next];
  const transient = candidates.filter((item) => !item.action).slice(-MAX_VISIBLE);
  toasts = candidates.filter((item) => item.action || transient.includes(item));
  emit();
  return id;
}

export function dismissToast(id: number): void {
  toasts = toasts.filter((item) => item.id !== id);
  emit();
}

/** Test seam: the current queue. */
export function currentToasts(): readonly Toast[] {
  return toasts;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const ICON = { success: "check_circle", info: "info", danger: "error" } as const;
const TONE = { success: "text-success", info: "text-info", danger: "text-danger" } as const;

function ToastItem({ item, waiting }: { item: Toast; waiting: number }) {
  const [paused, setPaused] = useState(false);
  const remaining = useRef(toastLifetime(item));
  useEffect(() => {
    if (paused || remaining.current === null) return;
    const started = Date.now();
    const timer = window.setTimeout(() => dismissToast(item.id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(1000, (remaining.current ?? LIFETIME_MS) - (Date.now() - started));
    };
  }, [item.id, paused]);
  return (
    <li
      data-toast={item.tone}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="flex min-h-(--strip-height) w-full items-center gap-3 border-t border-accent bg-overlay px-4 py-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] text-meta"
    >
      {item.posterUrl ? (
        <PosterThumb posterUrl={item.posterUrl} resourceRef={item.resourceRef} />
      ) : (
        <UiIcon name={ICON[item.tone]} className={TONE[item.tone]} />
      )}
      <p className="min-w-0 flex-1 break-words text-ink">
        {item.title}
        {item.detail && <span className="ml-2 text-ink-2">{item.detail}</span>}
      </p>
      {waiting > 0 && <span className="shrink-0 text-ink-3">{t("toast.waiting", { count: waiting })}</span>}
      {item.action && (
        <Button
          variant="ghost"
          onClick={() => {
            item.action?.run();
            dismissToast(item.id);
          }}
          className="shrink-0 px-2 text-accent md:min-h-7 md:py-0.5"
        >
          {item.action.label}
        </Button>
      )}
      <Button
        variant="ghost"
        aria-label={t("toast.close")}
        onClick={() => dismissToast(item.id)}
        className="shrink-0 px-2 text-ink-3 md:min-h-7 md:py-0.5"
      >
        {t("toast.closeEsc")}
      </Button>
    </li>
  );
}

/**
 * The message takes over the status strip: newest first, one at a time, in the strip's own place
 * at the bottom edge, so it never floats over the page. Escape closes it, unless a dialog or an open
 * panel answers Escape first.
 */
export function ToastHost() {
  const items = useSyncExternalStore(subscribe, currentToasts, currentToasts);
  const item = items.at(-1);
  useEffect(() => {
    if (!item) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], dialog[open]')) return;
      event.preventDefault();
      dismissToast(item.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [item]);
  return (
    <section
      aria-label={t("toast.region")}
      aria-live="polite"
      className="fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-[90] empty:hidden"
    >
      {item && (
        <ol>
          <ToastItem key={item.id} item={item} waiting={items.length - 1} />
        </ol>
      )}
    </section>
  );
}
