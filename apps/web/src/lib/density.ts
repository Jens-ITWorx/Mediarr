import { useEffect, useState } from "react";

/** Global interface density (master TODO 326), persisted per browser and (ST103) per account. */
export type UiDensity = "comfortable" | "compact" | "dense";
export const UI_DENSITIES: readonly UiDensity[] = ["comfortable", "compact", "dense"];
const KEY = "mediarr.ui.density";
const EVENT = "mediarr:density";

export function readUiDensity(): UiDensity {
  try {
    const stored = localStorage.getItem(KEY);
    return UI_DENSITIES.includes(stored as UiDensity) ? (stored as UiDensity) : "comfortable";
  } catch {
    return "comfortable";
  }
}

/** The root `data-density` attribute scales the spacing unit on desktop widths (see styles.css). */
export function applyUiDensity(density: UiDensity): void {
  if (typeof document === "undefined") return;
  if (density === "comfortable") delete document.documentElement.dataset.density;
  else document.documentElement.dataset.density = density;
}

/** ST103: store and apply a density chosen elsewhere (the account's saved value); pickers follow. */
export function storeUiDensity(density: UiDensity): void {
  applyUiDensity(density);
  try {
    localStorage.setItem(KEY, density);
  } catch {
    /* private mode — density resets next load */
  }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(EVENT, { detail: density }));
}

export function useUiDensity(): [UiDensity, (next: UiDensity) => void] {
  const [density, setDensity] = useState<UiDensity>(readUiDensity);
  useEffect(() => {
    const follow = (event: Event) => {
      const next = (event as CustomEvent<UiDensity>).detail;
      if (UI_DENSITIES.includes(next)) setDensity(next);
    };
    window.addEventListener(EVENT, follow);
    return () => window.removeEventListener(EVENT, follow);
  }, []);
  const persist = (next: UiDensity) => {
    setDensity(next);
    applyUiDensity(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* private mode — density resets next load */
    }
    // ST103: the account keeps it too, so another device shows the same density
    void import("./account-display-sync.js").then((sync) => sync.pushDisplayPref({ density: next }));
  };
  return [density, persist];
}
