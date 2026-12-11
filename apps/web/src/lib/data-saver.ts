/**
 * MA022: lighter pages on a slow or metered connection. With Save-Data, a 2g/3g link or the
 * reduced-data media query, posters come in their smallest size, detail backdrops are skipped and
 * pages are not preloaded on hover. A per-browser choice can force it on or off.
 */
export type DataSaverChoice = "auto" | "on" | "off";
export const DATA_SAVER_CHOICES: readonly DataSaverChoice[] = ["auto", "on", "off"];
const KEY = "mediarr.data-saver";

export function dataSaverActive(signals: {
  choice: DataSaverChoice;
  saveData?: boolean | undefined;
  effectiveType?: string | undefined;
  reducedDataQuery?: boolean | undefined;
}): boolean {
  if (signals.choice === "on") return true;
  if (signals.choice === "off") return false;
  return (
    signals.saveData === true ||
    signals.reducedDataQuery === true ||
    (typeof signals.effectiveType === "string" && ["slow-2g", "2g", "3g"].includes(signals.effectiveType))
  );
}

export function readDataSaverChoice(): DataSaverChoice {
  try {
    const value = localStorage.getItem(KEY);
    return value === "on" || value === "off" ? value : "auto";
  } catch {
    return "auto";
  }
}

/** Persist the choice and reload, so preloading and image sizes follow it everywhere at once. */
export function setDataSaverChoice(choice: DataSaverChoice): boolean {
  try {
    if (choice === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    return false;
  }
  if (typeof location !== "undefined") location.reload();
  return true;
}

/** This browser right now (read once per page load: the choice reloads the page). */
export function browserDataSaver(): boolean {
  if (typeof navigator === "undefined") return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  let reducedDataQuery = false;
  try {
    reducedDataQuery = typeof matchMedia === "function" && matchMedia("(prefers-reduced-data: reduce)").matches;
  } catch {
    reducedDataQuery = false;
  }
  return dataSaverActive({
    choice: readDataSaverChoice(),
    saveData: connection?.saveData,
    effectiveType: connection?.effectiveType,
    reducedDataQuery,
  });
}

let cached: boolean | null = null;
export function dataSaver(): boolean {
  if (cached === null) cached = browserDataSaver();
  return cached;
}