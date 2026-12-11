/**
 * VI099: a true-black night look for OLED phones. It only changes the dark appearance (the
 * system's light mode keeps its own surfaces); surfaces go to pure black and posters dim a little.
 * A per-browser choice, applied at start-up and immediately when changed.
 */
export type NightTheme = "graphite" | "black";
export const NIGHT_THEMES: readonly NightTheme[] = ["graphite", "black"];
const KEY = "mediarr.night-theme";

export function readNightTheme(store: Pick<Storage, "getItem"> | null = safeStorage()): NightTheme {
  try {
    return store?.getItem(KEY) === "black" ? "black" : "graphite";
  } catch {
    return "graphite";
  }
}

/** The attribute value the root element carries for a choice (none for the default). */
export function nightThemeAttribute(theme: NightTheme): string | null {
  return theme === "black" ? "black" : null;
}

export function applyNightTheme(theme: NightTheme = readNightTheme()): void {
  if (typeof document === "undefined") return;
  const value = nightThemeAttribute(theme);
  if (value) document.documentElement.dataset.night = value;
  else delete document.documentElement.dataset.night;
  // the browser chrome follows the page in dark mode
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"][media="(prefers-color-scheme: dark)"]');
  if (meta) meta.content = value ? "#000000" : "#0b0d12";
}

export function setNightTheme(theme: NightTheme): void {
  try {
    const store = safeStorage();
    if (theme === "graphite") store?.removeItem(KEY);
    else store?.setItem(KEY, theme);
  } catch {
    /* unavailable storage: still apply for this page */
  }
  applyNightTheme(theme);
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
