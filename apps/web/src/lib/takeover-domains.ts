/**
 * SN113: the takeover state per media type, for the mode bar's disclosure. Read-only.
 *
 * - Observe, Shadow and Full apply to every media type alike.
 * - Partial takes over exactly one media type (`scope.domain` of GET /migration/takeover); the
 *   server keeps deny-all on for everything else, so every other media type stays in Observe.
 * - While the partial scope is unknown (not an admin, not read yet, read failed, malformed) no
 *   media type is guessed: each one says unknown.
 */
export const TAKEOVER_DOMAINS = ["movie", "series", "music", "book", "audiobook"] as const;
export type TakeoverDomain = (typeof TAKEOVER_DOMAINS)[number];
export type DomainTakeoverMode = "observe" | "shadow" | "partial" | "full" | "unmanaged" | "unknown";

const GLOBAL_MODES = ["observe", "shadow", "full", "unmanaged"] as const;

export function isTakeoverDomain(value: unknown): value is TakeoverDomain {
  return typeof value === "string" && (TAKEOVER_DOMAINS as readonly string[]).includes(value);
}

/** The partial scope's domain from a GET /migration/takeover answer, or null when unreadable. */
export function partialScopeDomain(raw: unknown): TakeoverDomain | null {
  if (!raw || typeof raw !== "object") return null;
  const state = (raw as { state?: unknown }).state;
  if (!state || typeof state !== "object") return null;
  const { mode, scope } = state as { mode?: unknown; scope?: unknown };
  if (mode !== "partial" || !scope || typeof scope !== "object") return null;
  const domain = (scope as { domain?: unknown }).domain;
  return isTakeoverDomain(domain) ? domain : null;
}

export function takeoverDomainRows(
  globalMode: string | undefined,
  partialDomain: TakeoverDomain | null
): { domain: TakeoverDomain; mode: DomainTakeoverMode }[] {
  return TAKEOVER_DOMAINS.map((domain) => {
    if ((GLOBAL_MODES as readonly string[]).includes(globalMode ?? ""))
      return { domain, mode: globalMode as DomainTakeoverMode };
    if (globalMode === "partial" && partialDomain !== null)
      return { domain, mode: domain === partialDomain ? "partial" : "observe" };
    return { domain, mode: "unknown" };
  });
}
