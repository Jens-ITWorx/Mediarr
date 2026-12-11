/**
 * MA038: after the first start, fetch the chunks of the most visited pages in an idle moment so the
 * service worker caches them. Skipped when the browser asks to save data or the link is very slow.
 */
export function shouldWarmRoutes(connection: unknown): boolean {
  if (!connection || typeof connection !== "object") return true;
  const info = connection as { saveData?: unknown; effectiveType?: unknown };
  if (info.saveData === true) return false;
  return !(info.effectiveType === "slow-2g" || info.effectiveType === "2g");
}

/** Runs the loaders one after another; a failing chunk never stops the rest or surfaces an error. */
export async function warmRoutes(loaders: readonly (() => Promise<unknown>)[]): Promise<number> {
  let loaded = 0;
  for (const load of loaders) {
    try {
      await load();
      loaded++;
    } catch {
      /* a missing chunk loads normally on navigation */
    }
  }
  return loaded;
}
