import { useEffect } from "react";

/**
 * MA078: on a phone held sideways height is scarce. Mediarr's phone chrome is the top bar (there
 * is no bottom bar), so it slides away while you scroll down and comes back as soon as you scroll
 * up or reach the top. Other screens never hide it; the CSS only acts in short landscape views.
 */
export function nextChromeHidden(previousY: number, y: number, hidden: boolean): boolean {
  if (y <= 8) return false;
  const delta = y - previousY;
  if (delta > 6) return true;
  if (delta < -6) return false;
  return hidden;
}

export function useLandscapeChromeHiding(): void {
  useEffect(() => {
    if (typeof window === "undefined" || typeof matchMedia !== "function") return;
    const query = matchMedia("(orientation: landscape) and (max-height: 500px) and (pointer: coarse)");
    const root = document.documentElement;
    let previous = window.scrollY;
    let hidden = false;
    let frame = 0;
    const set = (value: boolean) => {
      if (value === hidden) return;
      hidden = value;
      if (value) root.dataset.chromeHidden = "";
      else delete root.dataset.chromeHidden;
    };
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const y = window.scrollY;
        // a focused field keeps the bar visible (its own label may sit behind it otherwise)
        const typing = document.activeElement instanceof HTMLElement && document.activeElement.matches("input, textarea, select");
        set(query.matches && !typing && nextChromeHidden(previous, y, hidden));
        previous = y;
      });
    };
    const onChange = () => {
      if (!query.matches) set(false);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    query.addEventListener?.("change", onChange);
    return () => {
      window.removeEventListener("scroll", onScroll);
      query.removeEventListener?.("change", onChange);
      if (frame) cancelAnimationFrame(frame);
      set(false);
    };
  }, []);
}
