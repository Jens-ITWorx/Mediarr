/**
 * ST040 — which delay profile applies to an item.
 *
 * A delay profile may be scoped to media domains and/or tags. Resolution is deterministic and the
 * most specific match wins:
 *
 *   1. tag + domain — the profile lists tags AND domains and the item matches both;
 *   2. tag          — the profile lists only tags and the item carries one of them;
 *   3. domain       — the profile lists only domains and the item is in one of them;
 *   4. default      — the active (global) delay profile.
 *
 * Within one tier the tie-break is, in order: the profile naming the most specific of the item's
 * domains (an Anime profile beats a Series profile for an anime series), then the narrower profile
 * (fewer listed domains + tags), then list order (created_at, id — the order the API lists them).
 *
 * A profile with neither domains nor tags is unscoped: it is only used when it is the default.
 */

import { DELAY_PROFILE_DOMAINS } from "@mediarr/contracts/requests/delayProfiles";

/** Domains a delay profile can be scoped to; anime is a Series classification. */
export { DELAY_PROFILE_DOMAINS };
export type DelayProfileDomain = (typeof DELAY_PROFILE_DOMAINS)[number];

export interface DelayScopeProfile {
  id: string;
  /** null or empty = no domain restriction */
  mediaDomains: readonly string[] | null;
  /** null or empty = no tag restriction */
  tagIds: readonly number[] | null;
}

export interface DelayScopeTarget {
  /** The item's domains, general to specific (an anime series is ["series", "anime"]). */
  domains: readonly string[];
  tagIds: readonly number[];
}

export type DelayScopeMatch = "tag+domain" | "tag" | "domain" | "default";

export function isScopedDelayProfile(profile: DelayScopeProfile): boolean {
  return (profile.mediaDomains?.length ?? 0) > 0 || (profile.tagIds?.length ?? 0) > 0;
}

/** The current decision domains for scope matching, matching release-restriction semantics. */
export function delayScopeDomains(domain: string, anime = false): string[] {
  return domain === "anime" || (domain === "series" && anime) ? ["series", "anime"] : [domain];
}

const TIER: Record<Exclude<DelayScopeMatch, "default">, number> = {
  "tag+domain": 3,
  tag: 2,
  domain: 1,
};

/** Pure: picks the profile that applies to `target`, or `fallback` when no scoped profile matches. */
export function resolveDelayProfile<P extends DelayScopeProfile>(
  profiles: readonly P[],
  fallback: P,
  target: DelayScopeTarget
): { profile: P; matchedBy: DelayScopeMatch } {
  let best: { profile: P; matchedBy: DelayScopeMatch; key: number[] } | null = null;
  profiles.forEach((profile, index) => {
    const domains = profile.mediaDomains ?? [];
    const tags = profile.tagIds ?? [];
    if (domains.length === 0 && tags.length === 0) return;
    const domainHits = domains.filter((d) => target.domains.includes(d));
    if (domains.length > 0 && domainHits.length === 0) return;
    if (tags.length > 0 && !tags.some((tag) => target.tagIds.includes(tag))) return;
    const matchedBy: Exclude<DelayScopeMatch, "default"> =
      tags.length > 0 && domains.length > 0 ? "tag+domain" : tags.length > 0 ? "tag" : "domain";
    const specificity = domainHits.length
      ? Math.max(...domainHits.map((d) => target.domains.indexOf(d)))
      : -1;
    // larger wins on every element
    const key = [TIER[matchedBy], specificity, -(domains.length + tags.length), -index];
    if (!best || compare(key, best.key) > 0) best = { profile, matchedBy, key };
  });
  const winner = best as { profile: P; matchedBy: DelayScopeMatch } | null;
  return winner
    ? { profile: winner.profile, matchedBy: winner.matchedBy }
    : { profile: fallback, matchedBy: "default" };
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** Tolerant decoding of the stored JSON columns; unreadable values never widen a scope silently. */
export function parseDelayScopeColumn(
  value: string | null | undefined,
  kind: "domains"
): string[] | null;
export function parseDelayScopeColumn(
  value: string | null | undefined,
  kind: "tags"
): number[] | null;
export function parseDelayScopeColumn(
  value: string | null | undefined,
  kind: "domains" | "tags"
): string[] | number[] | null {
  if (value == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) return kind === "domains" ? ["__invalid__"] : [-1];
  if (kind === "domains") return parsed.filter((v): v is string => typeof v === "string");
  return parsed.filter((v): v is number => Number.isSafeInteger(v));
}

/** App setting holding the automatic tag rules (Radarr/Sonarr "Auto Tagging" on a quality profile). */
export const TAG_PROFILE_RULES_SETTING = "tags.profileRules";
export const TAG_PROFILE_RULE_LIMIT = 200;

export interface TagProfileRule {
  /** compat_tags.id the item counts as carrying */
  tagId: number;
  /** quality_profiles.id that grants the tag */
  qualityProfileId: string;
}

/** Parses the stored rules; malformed entries are dropped, the result is sorted and unique. */
export function parseTagProfileRules(value: string | null | undefined): TagProfileRule[] {
  if (!value) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Map<string, TagProfileRule>();
  for (const entry of raw.slice(0, TAG_PROFILE_RULE_LIMIT)) {
    if (!entry || typeof entry !== "object") continue;
    const { tagId, qualityProfileId } = entry as Record<string, unknown>;
    if (!Number.isSafeInteger(tagId) || (tagId as number) <= 0) continue;
    if (typeof qualityProfileId !== "string" || !qualityProfileId || qualityProfileId.length > 64) continue;
    seen.set(`${tagId as number}:${qualityProfileId}`, { tagId: tagId as number, qualityProfileId });
  }
  return [...seen.values()].sort((a, b) =>
    a.qualityProfileId === b.qualityProfileId ? a.tagId - b.tagId : a.qualityProfileId < b.qualityProfileId ? -1 : 1
  );
}

/** The tag ids the rules grant to an item that uses this quality profile. */
export function tagsFromProfileRules(rules: readonly TagProfileRule[], qualityProfileId: string): number[] {
  return rules.filter((rule) => rule.qualityProfileId === qualityProfileId).map((rule) => rule.tagId);
}
