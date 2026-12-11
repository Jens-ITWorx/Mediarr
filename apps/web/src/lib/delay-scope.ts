import { DELAY_PROFILE_DOMAINS } from "@mediarr/contracts/requests/delayProfiles";
import { t } from "../i18n/messages.js";

export type DelayDomain = (typeof DELAY_PROFILE_DOMAINS)[number];
export { DELAY_PROFILE_DOMAINS };

export function delayDomainLabel(domain: string): string {
  switch (domain) {
    case "movie":
      return t("delayScope.domain.movie");
    case "series":
      return t("delayScope.domain.series");
    case "anime":
      return t("delayScope.domain.anime");
    case "music":
      return t("delayScope.domain.music");
    case "book":
      return t("delayScope.domain.book");
    case "audiobook":
      return t("delayScope.domain.audiobook");
    case "comic":
      return t("delayScope.domain.comic");
    case "adult":
      return t("delayScope.domain.adult");
    default:
      return domain;
  }
}

/** Absent (older server) or empty scope lists both mean "applies everywhere". */
export function scopeList<T>(value: readonly T[] | null | undefined): T[] {
  return Array.isArray(value) ? [...value] : [];
}

/**
 * ST040 "applies to" line for one profile. Mirrors the server resolver: the default covers
 * everything no scoped profile claims; an unscoped non-default profile is used nowhere.
 */
export function delayProfileAppliesTo(
  profile: { mediaDomains?: readonly string[] | null; tagIds?: readonly number[] | null },
  isDefault: boolean,
  tagLabel: (id: number) => string
): string {
  const domains = scopeList(profile.mediaDomains).map(delayDomainLabel).join(", ");
  const tags = scopeList(profile.tagIds).map(tagLabel).join(", ");
  if (isDefault) return t("delayScope.appliesDefault");
  if (domains && tags) return t("delayScope.appliesDomainsAndTags", { domains, tags });
  if (tags) return t("delayScope.appliesTags", { tags });
  if (domains) return t("delayScope.appliesDomains", { domains });
  return t("delayScope.appliesNowhere");
}
