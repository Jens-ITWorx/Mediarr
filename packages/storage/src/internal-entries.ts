/**
 * Mediarr-owned directory entries that live INSIDE library roots. Every library walker (scan,
 * discovery, integrity, unregistered-media, comic library scan) must skip them: they are never
 * media, never orphans and never import candidates.
 */

/** S2 — the per-library-root recycle bin. It lives on the same filesystem as the media it holds. */
export const RECYCLE_DIR_NAME = ".mediarr-recycle";

/** True for an entry name a library walker must never descend into or report. */
export function isMediarrInternalEntryName(name: string): boolean {
  return (
    name === RECYCLE_DIR_NAME ||
    name.startsWith(".mediarr-dedup-") ||
    name.startsWith(".mediarr-xmove-")
  );
}
