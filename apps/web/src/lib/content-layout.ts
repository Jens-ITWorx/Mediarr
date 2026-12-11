export type ContentLayout = "fluid" | "wide" | "focused";

/**
 * Desktop content width is a shell concern, not a per-page styling accident.
 *
 * `fluid` is for media libraries, queues, tables, calendars and operator workspaces where horizontal
 * space carries useful information. `wide` keeps configuration/system surfaces generous without
 * stretching form copy across an ultrawide monitor. `focused` deliberately preserves compact
 * security/onboarding-style journeys.
 */
const FLUID_PREFIXES = [
  "/library",
  "/movies",
  "/movie/",
  "/series",
  "/collections",
  "/music",
  "/games",
  "/books",
  "/audiobooks",
  "/comics",
  "/podcasts",
  "/creators",
  "/creator-subscriptions",
  "/creator-media",
  "/explorer",
  "/wanted",
  "/calendar",
  "/activity",
  "/downloads",
  "/recovery",
  "/restore-rebuild",
  "/workbench",
  "/indexers",
  "/import-lists",
  "/integrations",
  "/storage",
  "/studio",
] as const;

const WIDE_PREFIXES = [
  "/settings",
  "/policy",
  "/release-lab",
  "/system",
  "/operations",
  "/migration",
] as const;

const FOCUSED_PREFIXES = ["/security", "/onboarding"] as const;

function matches(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

export function contentLayoutForPath(pathname: string): ContentLayout {
  if (pathname === "/") return "fluid";
  if (FOCUSED_PREFIXES.some((prefix) => matches(pathname, prefix))) return "focused";
  if (WIDE_PREFIXES.some((prefix) => matches(pathname, prefix))) return "wide";
  if (FLUID_PREFIXES.some((prefix) => matches(pathname, prefix))) return "fluid";
  // Unknown first-party pages benefit from the generous but bounded default rather than silently
  // falling back to a narrow marketing-site column.
  return "wide";
}
