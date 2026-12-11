import { useEffect, useEffectEvent } from "react";

/**
 * MA058 / SN065: on a phone the system back gesture closes the open layer (dialog, sheet, menu)
 * before it leaves the page. The browser's CloseWatcher turns that gesture into a close request
 * without touching history, so the router, scroll restoration and deep links stay untouched. It is
 * only armed on touch devices: desktop Escape handling is already owned by each layer, and a second
 * listener there would close two layers at once. Browsers without CloseWatcher keep today's
 * behaviour.
 */
interface CloseWatcherLike {
  addEventListener(type: "close", listener: () => void): void;
  destroy(): void;
}

export interface SystemBackEnv {
  CloseWatcher?: (new () => CloseWatcherLike) | undefined;
  coarsePointer: () => boolean;
}

function browserEnv(): SystemBackEnv {
  const ctor = (globalThis as { CloseWatcher?: new () => CloseWatcherLike }).CloseWatcher;
  return {
    CloseWatcher: ctor,
    coarsePointer: () =>
      typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches,
  };
}

/** Arms one close watcher for an open layer; returns the disarm function (a no-op when unsupported). */
export function armSystemBack(onClose: () => void, env: SystemBackEnv = browserEnv()): () => void {
  if (!env.CloseWatcher || !env.coarsePointer()) return () => undefined;
  let watcher: CloseWatcherLike;
  try {
    watcher = new env.CloseWatcher();
  } catch {
    return () => undefined;
  }
  let active = true;
  watcher.addEventListener("close", () => {
    if (!active) return;
    active = false;
    onClose();
  });
  return () => {
    if (!active) return;
    active = false;
    watcher.destroy();
  };
}

/** Closes the layer on the phone's back gesture while `open` is true. */
export function useSystemBackClose(open: boolean, onClose: () => void, enabled = true): void {
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (!open || !enabled) return;
    return armSystemBack(() => close());
  }, [open, enabled]);
}
