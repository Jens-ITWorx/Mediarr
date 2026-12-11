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

function ToastItem({ item }: { item: Toast }) {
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
      className="pointer-events-auto flex w-full items-start gap-3 rounded-panel bg-overlay p-3 shadow-e3 transition-[translate,scale] duration-(--dur-base) ease-(--ease-spring) starting:translate-y-(--motion-rise) starting:scale-[0.98]"
    >
      {item.posterUrl ? (
        <PosterThumb posterUrl={item.posterUrl} resourceRef={item.resourceRef} />
      ) : (
        <UiIcon name={ICON[item.tone]} className={`mt-0.5 ${TONE[item.tone]}`} />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-ui font-medium text-ink">{item.title}</p>
        {item.detail && <p className="mt-0.5 text-meta text-ink-3">{item.detail}</p>}
      </div>
      {item.action && (
        <Button
          variant="ghost"
          onClick={() => {
            item.action?.run();
            dismissToast(item.id);
          }}
          className="shrink-0 px-2 font-medium text-accent"
        >
          {item.action.label}
        </Button>
      )}
      <Button
        variant="ghost"
        aria-label={t("toast.close")}
        onClick={() => dismissToast(item.id)}
        className="shrink-0 px-2 text-ink-3"
      >
        <UiIcon name="close" className="text-meta" />
      </Button>
    </li>
  );
}

export function ToastHost() {
  const items = useSyncExternalStore(subscribe, currentToasts, currentToasts);
  return (
    <section
      aria-label={t("toast.region")}
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-[90] flex justify-center p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:justify-end sm:p-5"
    >
      <ol className="pointer-events-auto flex max-h-[70dvh] w-full max-w-sm flex-col gap-2 overflow-y-auto">
        {items.map((item) => (
          <ToastItem key={item.id} item={item} />
        ))}
      </ol>
    </section>
  );
}
