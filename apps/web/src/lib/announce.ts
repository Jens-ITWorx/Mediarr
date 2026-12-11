/**
 * MA103: a short polite announcement after a toggle that saved ("Monitoring on for Dune, season 2"),
 * so a screen reader user hears that it worked even when the control barely changed. One shared
 * live region; the text is cleared again so it never lingers as a second copy of a label.
 */
let region: HTMLElement | null = null;
let clearTimer: ReturnType<typeof setTimeout> | null = null;

export const ANNOUNCE_CLEAR_MS = 5_000;

export function monitorAnnouncement(monitored: boolean, name: string, words: { on: string; off: string }): string {
  return (monitored ? words.on : words.off).replace("{name}", name.trim());
}

export function announce(text: string): void {
  if (typeof document === "undefined" || !text.trim()) return;
  if (!region || !region.isConnected) {
    region = document.createElement("div");
    region.setAttribute("aria-live", "polite");
    region.setAttribute("role", "status");
    region.className = "sr-only";
    region.dataset.announcer = "";
    document.body.appendChild(region);
  }
  const target = region;
  // A changed text node is what screen readers pick up; empty it first so a repeat is read again.
  target.textContent = "";
  window.setTimeout(() => {
    target.textContent = text;
  }, 50);
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = setTimeout(() => {
    target.textContent = "";
  }, ANNOUNCE_CLEAR_MS);
}