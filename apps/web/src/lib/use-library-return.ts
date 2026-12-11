import { useEffect } from "react";
import { useRouterState } from "@tanstack/react-router";
import {
  alignLibraryReturn,
  captureLibraryReturnForLink,
  captureLibraryReturnPosition,
  forgetLibraryReturn,
  libraryHistoryEntryKey,
  libraryQueryKeyIdentity,
  readLibraryReturn,
  rememberLibraryReturn,
} from "./library-return.js";

let poppedEntryKey: string | undefined;
if (typeof window !== "undefined") {
  window.addEventListener(
    "popstate",
    (event) => {
      poppedEntryKey = libraryHistoryEntryKey(event.state);
    },
    true
  );
}

/** Capture only valid list state and replay it only when this exact history entry is reached by Back. */
export function useLibraryReturn(queryKey: readonly unknown[], ready: boolean): void {
  const locationState = useRouterState({ select: (state) => state.location.state });
  const entryKey = libraryHistoryEntryKey(locationState);
  const identity = libraryQueryKeyIdentity(queryKey);

  useEffect(() => {
    if (!entryKey || typeof window === "undefined") return;
    const container = document.querySelector<HTMLElement>("[data-library-stack]");
    if (!container) return;
    let frame = 0;
    const capture = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!container.isConnected || !ready || poppedEntryKey === entryKey) return;
        const position = captureLibraryReturnPosition(container, window.scrollY);
        rememberLibraryReturn({
          entryKey,
          queryKey: identity,
          ...position,
          capturedAt: Date.now(),
        });
      });
    };
    const onClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!target || !container.contains(target) || !ready) return;
      cancelAnimationFrame(frame);
      rememberLibraryReturn({
        entryKey,
        queryKey: identity,
        ...captureLibraryReturnForLink(target as HTMLAnchorElement, window.scrollY),
        capturedAt: Date.now(),
      });
    };
    window.addEventListener("scroll", capture, { passive: true });
    document.addEventListener("click", onClick, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", capture);
      document.removeEventListener("click", onClick, true);
    };
  }, [entryKey, identity, ready]);

  useEffect(() => {
    if (!entryKey || !ready || poppedEntryKey !== entryKey || typeof window === "undefined") return;
    const record = readLibraryReturn(entryKey, identity);
    poppedEntryKey = undefined;
    if (!record) return;
    const frames: number[] = [];
    let cancelled = false;
    const stop = () => {
      cancelled = true;
      frames.forEach(cancelAnimationFrame);
    };
    const container = document.querySelector<HTMLElement>("[data-library-stack]");
    if (!container) return;
    const cancelOnInput = (event: Event) => {
      if (
        event.type !== "keydown" ||
        ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(
          (event as KeyboardEvent).key
        )
      )
        stop();
      else stop();
    };
    window.addEventListener("wheel", cancelOnInput, { passive: true, once: true });
    window.addEventListener("touchstart", cancelOnInput, { passive: true, once: true });
    window.addEventListener("keydown", cancelOnInput, { once: true });
    const align = (remaining: number) => {
      if (cancelled || !container.isConnected) return;
      alignLibraryReturn(container, record);
      if (remaining > 0) frames.push(requestAnimationFrame(() => align(remaining - 1)));
      else {
        forgetLibraryReturn(entryKey, identity);
        window.removeEventListener("wheel", cancelOnInput);
        window.removeEventListener("touchstart", cancelOnInput);
        window.removeEventListener("keydown", cancelOnInput);
      }
    };
    frames.push(requestAnimationFrame(() => align(4)));
    return () => {
      stop();
      window.removeEventListener("wheel", cancelOnInput);
      window.removeEventListener("touchstart", cancelOnInput);
      window.removeEventListener("keydown", cancelOnInput);
    };
  }, [entryKey, identity, ready]);
}
