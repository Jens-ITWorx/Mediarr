import {
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useBlocker } from "@tanstack/react-router";
import { toast } from "./ToastHost.js";
import { createPortal } from "react-dom";
import { NestedDialogFooterContext } from "./nested-dialog-footer.js";
import { createDirtyActionCoordinator } from "../lib/dirty-action-coordinator.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { editorShortcutIntent } from "../lib/shortcuts.js";
import { confirmAction } from "./ConfirmHost.js";
import { configurationDiscardGuardCount } from "../lib/configuration-navigation.js";

const coordinator = createDirtyActionCoordinator();
const navigationCoordinator = createDirtyActionCoordinator();
const serverSnapshot = { activeId: null as string | null, count: 0 };

/** One router boundary for all visible page forms; pending writes are never abandoned silently. */
export function DirtyFormNavigationGuard({ enabled }: { enabled: boolean }) {
  useBlocker({
    shouldBlockFn: ({ current, next }) => {
      if (
        !enabled ||
        !navigationCoordinator.getSnapshot().count ||
        (current.pathname === next.pathname &&
          JSON.stringify(current.search) === JSON.stringify(next.search))
      )
        return false;
      // Every dirty bar belongs to an editor that asks "keep editing / discard" itself: let that
      // confirmation answer instead of refusing without a choice. Busy writes are always refused.
      if (
        !navigationCoordinator.busyCount() &&
        navigationCoordinator.getSnapshot().count <= configurationDiscardGuardCount()
      )
        return false;
      toast({
        title: t(
          navigationCoordinator.busyCount()
            ? "settingsPanels.uncertain"
            : "settingsPanels.finishFirst"
        ),
        tone: "info",
      });
      return true;
    },
    enableBeforeUnload: () => enabled && navigationCoordinator.getSnapshot().count > 0,
    disabled: !enabled,
  });
  return null;
}

/** Keep the real controls/handlers, form ownership and disabled state; never synthesize a save. */
export function DirtyFormActions({
  dirty,
  native = false,
  nativeBaselineKey,
  additionalDirty = false,
  busy = false,
  revision,
  label,
  surface = "page",
  className = "",
  cancel = false,
  onCancel,
  children,
}: {
  /** Explicit authoritative structure revision; never derive this from local row edits. */
  nativeBaselineKey?: string | number;
  additionalDirty?: boolean;
  busy?: boolean;
  revision?: unknown;
  label?: string;
  surface?: "page" | "dialog" | "nested-dialog";
  className?: string;
  cancel?: boolean;
  onCancel?: () => void;
  children: ReactNode;
} & ({ native: true; dirty?: never } | { native?: false; dirty: boolean })) {
  const nested = useContext(NestedDialogFooterContext);
  const id = useId();
  const actions = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [nativeDirty, setNativeDirty] = useState(false);
  const [nativeRevision, setNativeRevision] = useState(0);
  const [visible, setVisible] = useState(true);
  const form = useRef<HTMLFormElement | null>(null);
  const changed = (native ? nativeDirty : dirty === true) || additionalDirty;
  const nestedPinned =
    surface === "nested-dialog" && changed && nested?.mobile === true && nested.host !== null;
  useLayoutEffect(() => {
    if (surface !== "nested-dialog" || !nested) return;
    nested.setActive(changed);
    return () => nested.setActive(false);
  }, [surface, changed, nested?.setActive]);
  const state = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getSnapshot,
    () => serverSnapshot
  );
  // Shared unload fence for every mounted page form using this action bar. Native browser
  // navigation stays protected even outside the settings-specific router boundary.
  useLayoutEffect(() => {
    if (surface !== "page" || !changed || !visible) return;
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [surface, changed, visible]);
  const floating = surface === "page" && changed && state.activeId === id;
  useLayoutEffect(() => {
    const element = actions.current;
    if (!element || surface !== "page" || !changed) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setVisible(element.getClientRects().length > 0 && rect.width > 0 && rect.height > 0);
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, [surface, changed]);
  // Native defaultValue/defaultChecked forms retain their original submit/reset semantics.
  // Controlled forms supply their actual saved-state comparison through dirty/additionalDirty.
  useLayoutEffect(() => {
    const owner = actions.current?.closest("form") ?? null;
    form.current = owner;
    if (!owner || !native) return;
    const names = () =>
      JSON.stringify(
        Array.from(owner.elements).flatMap((control) =>
          control instanceof HTMLInputElement ||
          control instanceof HTMLSelectElement ||
          control instanceof HTMLTextAreaElement
            ? control.name
              ? [`${control.tagName}:${control.name}`]
              : []
            : []
        )
      );
    const initialNames = names();
    let frame = 0;
    const update = (edited: boolean) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const different =
          names() !== initialNames ||
          Array.from(owner.elements).some((control) => {
            if (control instanceof HTMLInputElement)
              return control.type === "checkbox" || control.type === "radio"
                ? control.checked !== control.defaultChecked
                : !["submit", "button", "reset"].includes(control.type) &&
                    control.value !== control.defaultValue;
            if (control instanceof HTMLTextAreaElement)
              return control.value !== control.defaultValue;
            if (control instanceof HTMLSelectElement) {
              const selected = Array.from(control.options)
                .filter((option) => option.selected)
                .map((option) => option.value);
              const initial = Array.from(control.options)
                .filter((option) => option.defaultSelected)
                .map((option) => option.value);
              if (!control.multiple && initial.length === 0 && control.options.length)
                initial.push(
                  Array.from(control.options).find((option) => !option.disabled)?.value ??
                    control.options[0]!.value
                );
              return JSON.stringify(selected) !== JSON.stringify(initial);
            }
            return false;
          });
        setNativeDirty(different);
        if (edited) setNativeRevision((value) => value + 1);
      });
    };
    const edit = () => update(true);
    const defaults = new MutationObserver(() => update(false));
    defaults.observe(owner, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["value", "checked", "selected"],
    });
    owner.addEventListener("input", edit);
    owner.addEventListener("change", edit);
    owner.addEventListener("reset", edit);
    owner.addEventListener("click", edit);
    update(false);
    return () => {
      cancelAnimationFrame(frame);
      defaults.disconnect();
      owner.removeEventListener("input", edit);
      owner.removeEventListener("change", edit);
      owner.removeEventListener("reset", edit);
      owner.removeEventListener("click", edit);
    };
  }, [native, nativeBaselineKey]);
  useLayoutEffect(() => {
    if (surface !== "page" || !changed || !visible) {
      coordinator.remove(id);
      return;
    }
    coordinator.update(id, busy);
  }, [id, surface, changed, busy, visible]);
  useLayoutEffect(() => {
    if (surface === "page" && changed) coordinator.activate(id);
  }, [id, surface, changed, revision, nativeRevision]);
  useLayoutEffect(() => {
    if (surface !== "page" || !changed) return;
    const owner = actions.current?.closest("form");
    if (!owner) return;
    const activate = () => coordinator.activate(id);
    owner.addEventListener("input", activate);
    owner.addEventListener("change", activate);
    owner.addEventListener("focusin", activate);
    return () => {
      owner.removeEventListener("input", activate);
      owner.removeEventListener("change", activate);
      owner.removeEventListener("focusin", activate);
    };
  }, [id, surface, changed]);
  useLayoutEffect(() => () => coordinator.remove(id), [id]);
  // ST009: in the editor that is being edited, Ctrl+S presses its own Save control and Escape asks
  // before pressing its own Discard control. Nothing is synthesized: a disabled Save stays disabled.
  const discardable = Boolean(cancel || onCancel);
  useLayoutEffect(() => {
    if (surface !== "page" || !changed || state.activeId !== id) return;
    const onKey = (event: KeyboardEvent) => {
      const intent = editorShortcutIntent(event);
      if (!intent || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const bar = actions.current;
      if (!bar) return;
      if (intent === "save") {
        event.preventDefault();
        const submit = bar.querySelector<HTMLButtonElement>(
          'button[type="submit"]:not(:disabled), button[data-dirty-save]:not(:disabled)'
        );
        if (!busy && submit) submit.click();
        return;
      }
      // Escape only discards the form the focus is in, so it never reaches across the page
      const owner = form.current ?? bar.parentElement;
      if (!discardable || busy || !owner?.contains(document.activeElement)) return;
      const discard = bar.querySelector<HTMLButtonElement>("button[data-dirty-discard]:not(:disabled)");
      if (!discard) return;
      event.preventDefault();
      void confirmAction(t("settings.form.discardConfirm"), {
        confirmLabel: t("policyExperience.discard"),
        cancelLabel: t("settings.form.keepEditing"),
      }).then((ok) => {
        if (ok) discard.click();
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id, surface, changed, busy, discardable, state.activeId]);
  useLayoutEffect(() => {
    if (changed && visible) navigationCoordinator.update(id, busy);
    else navigationCoordinator.remove(id);
    return () => navigationCoordinator.remove(id);
  }, [id, changed, visible, busy]);
  useLayoutEffect(() => {
    const element = actions.current;
    if (!element || !floating) return;
    const media = window.matchMedia("(max-width: 639px)");
    let scroller: HTMLElement = element.parentElement ?? document.documentElement;
    while (
      scroller !== document.documentElement &&
      !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)
    )
      scroller = scroller.parentElement ?? document.documentElement;
    const previous = scroller.style.scrollPaddingBottom;
    const update = () => {
      const size = Math.ceil(element.getBoundingClientRect().height);
      setHeight(size);
      scroller.style.scrollPaddingBottom = media.matches
        ? `calc(${size}px + var(--keyboard-inset, 0px) + var(--bottom-nav-height, 0px))`
        : previous;
      const focused = document.activeElement;
      if (media.matches && focused instanceof HTMLElement && !element.contains(focused)) {
        const bounds = focused.getBoundingClientRect(),
          bar = element.getBoundingClientRect();
        if (bounds.bottom > bar.top && bounds.top < bar.bottom)
          focused.scrollIntoView({ block: "nearest", behavior: "instant" });
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    media.addEventListener("change", update);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    update();
    return () => {
      observer.disconnect();
      media.removeEventListener("change", update);
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      scroller.style.scrollPaddingBottom = previous;
    };
  }, [floating]);
  const content = (
    <div
      style={{ "--dirty-actions-height": `${height}px` } as CSSProperties}
      className={
        floating
          ? "max-sm:min-h-[calc(var(--dirty-actions-height)_+_var(--keyboard-inset,0px)_+_var(--bottom-nav-height,0px))]"
          : ""
      }
    >
      <div
        ref={actions}
        data-dirty-form={changed ? "true" : undefined}
        data-dirty-busy={busy ? "true" : undefined}
        role="group"
        aria-label={label}
        onFocusCapture={() => {
          if (surface === "page" && changed) coordinator.activate(id);
        }}
        className={`${className} ${floating ? "max-sm:fixed max-sm:inset-x-0 max-sm:bottom-[calc(var(--keyboard-inset,0px)_+_var(--bottom-nav-height,0px))] max-sm:z-40 max-sm:max-h-[calc(100dvh_-_var(--keyboard-inset,0px)_-_1rem)] max-sm:overflow-y-auto max-sm:border-t max-sm:border-rule max-sm:bg-overlay max-sm:px-3 max-sm:py-3 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] max-sm:shadow-e3" : ""}`}
      >
        {changed && (
          <p className="mb-2 w-full text-meta font-medium text-ink-2">
            {t("settings.form.unsaved")}
            {label ? ` · ${label}` : ""}
          </p>
        )}
        {children}
        {(cancel || onCancel) && changed && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            data-dirty-discard=""
            onClick={() => {
              form.current?.reset();
              onCancel?.();
            }}
          >
            {t("policyExperience.discard")}
          </Button>
        )}
      </div>
    </div>
  );
  return nestedPinned && nested?.host ? createPortal(content, nested.host) : content;
}
