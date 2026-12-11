import { SETTINGS_GROUPS, SETTINGS_SECTIONS } from "../pages/settings-sections.js";
import { parseSettingsSearch } from "./settings-search.js";
import { parseReleaseRestrictionProfileFilter } from "./release-restriction-filter.js";

/** Only known Settings destinations receive configuration breadcrumbs and focus handling. */
export function settingsDestination(pathname: string, hash: string) {
  const anchor = hash.replace(/^#/, "");
  if (pathname === "/studio" && anchor === "profiles") {
    return SETTINGS_SECTIONS.find((section) => section.id === "profiles");
  }
  const matchingPath = SETTINGS_SECTIONS.filter((section) => section.to === pathname);
  if (!anchor && ["/settings/profiles", "/settings/release-restrictions"].includes(pathname)) {
    if (pathname === "/settings/release-restrictions")
      return matchingPath.find((section) => section.id === "release-restrictions");
    return matchingPath.find((section) => section.id === "profiles");
  }
  return matchingPath.find((section) => section.hash === anchor);
}

/** Distinct from page-owned q filters; never carries arbitrary return URLs or unbounded state. */
export function settingsReturnSearch(search: Record<string, unknown>) {
  return parseSettingsSearch({ q: search.settingsQuery });
}

/** Carries only a bounded Settings query into specialist editor routes. */
export function parseSettingsContextSearch(search: Record<string, unknown>) {
  const settingsQuery = parseSettingsSearch({ q: search.settingsQuery }).q;
  return settingsQuery ? { settingsQuery } : {};
}

/** Keep only bounded Settings context and an independently validated profile filter. */
export function parseRestrictionContextSearch(search: Record<string, unknown>) {
  const filter = parseReleaseRestrictionProfileFilter(search);
  return {
    ...parseSettingsContextSearch(search),
    ...(filter.profileId
      ? { profileId: filter.profileId }
      : filter.invalid
        ? { profileId: "invalid" }
        : {}),
  };
}

export function policyTabFromHash(hash: string): "formats" | "definitions" | "profiles" {
  const anchor = hash.replace(/^#/, "");
  if (["quality", "quality-definitions"].includes(anchor)) return "definitions";
  if (["quality-profiles", "profiles"].includes(anchor)) return "profiles";
  return "formats";
}

/** Stable category hashes coexist with all existing field/editor anchors. */
export function settingsGroupFromHash(hash: string): string {
  const anchor = hash.replace(/^#/, "");
  const category = SETTINGS_GROUPS.find((group) => `settings-group-${group.id}` === anchor);
  if (category) return category.id;
  const section = SETTINGS_SECTIONS.find((item) => item.to === "/settings" && item.hash === anchor);
  return (
    SETTINGS_GROUPS.find((group) =>
      (group.sections as readonly string[]).includes(section?.id ?? "")
    )?.id ?? "library"
  );
}
