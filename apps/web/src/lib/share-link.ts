/**
 * SN064, MA079: the link to what is on screen — path, active tab, filters and sort live in the
 * address, so the whole address is the view. Only this server's own address is ever shared.
 */
export function viewLink(location: { origin: string; pathname: string; search: string; hash: string }): string {
  return `${location.origin}${location.pathname}${location.search}${location.hash}`;
}

/**
 * How a link leaves the page: the system share sheet where the device has one (phones), else the
 * clipboard, else not at all.
 */
export function shareMode(nav: { share?: unknown; clipboard?: { writeText?: unknown } } | undefined, preferShare: boolean): "share" | "copy" | "none" {
  if (preferShare && typeof nav?.share === "function") return "share";
  if (typeof nav?.clipboard?.writeText === "function") return "copy";
  return "none";
}

/** A cancelled share sheet is the person's choice, not a failure worth a message. */
export function shareWasCancelled(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}
