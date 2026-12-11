import { t } from "../i18n/messages.js";
import { qualityLabel } from "./quality-label.js";
import { formatBytes } from "./format.js";
import type { AddRepresentationSlot, AddTitleDomain } from "./add-representation-profile.js";

/**
 * VI060 / FS064: profile intent in plain words, shared by Add and video Hero summaries.
 * Allowed qualities and the quality-upgrade stop goal are separate facts: higher qualities can
 * remain allowed above the goal. Missing facts stay absent; these are never file-coverage claims.
 */

type SizeLimitLike =
  | { unit?: "GiB"; minGb?: number; prefGb?: number; maxGb?: number }
  | { unit: "MiB/min"; min?: number; preferred?: number; max?: number };

export interface PlainQualityProfile {
  id: string;
  isDefault?: boolean;
  cutoff?: string | null;
  allowed?: readonly string[];
  upgradesAllowed?: boolean;
  sizeLimits?: Record<string, SizeLimitLike> | null;
}

export interface PlainSubtitleProfile {
  id: string;
  isDefault?: boolean;
  requirements?: unknown;
  audioExclusions?: unknown;
  equivalences?: unknown;
}

/** Typical runtimes used only to turn a per-minute size preference into an estimate. */
const TYPICAL_MINUTES: Record<AddTitleDomain, number> = { movie: 120, series: 45 };
const GIB = 1024 ** 3;

export function qualityCeiling(cutoff: string): string {
  const resolution = /(2160|1080|720|576|480)p/i.exec(cutoff)?.[1];
  return resolution ? `${resolution}p` : cutoff;
}

export function estimatedBytes(limit: SizeLimitLike | undefined, domain: AddTitleDomain): number | null {
  if (!limit) return null;
  if (limit.unit === "MiB/min") {
    const perMinute = limit.preferred ?? (limit.min !== undefined && limit.max !== undefined ? (limit.min + limit.max) / 2 : undefined);
    return perMinute && perMinute > 0 ? perMinute * 1024 * 1024 * TYPICAL_MINUTES[domain] : null;
  }
  const gb = limit.prefGb ?? (limit.minGb !== undefined && limit.maxGb !== undefined ? (limit.minGb + limit.maxGb) / 2 : undefined);
  return gb && gb > 0 ? gb * GIB : null;
}

/** Profile intent only; never an assertion about releases found or current file coverage. */
function concreteQuality(value: string): string {
  const label = qualityLabel(value);
  return label && label !== value ? `${label} (${value})` : value;
}

export function plainQualityLine(quality: PlainQualityProfile | undefined): string | null {
  if (!quality) return null;
  const parts: string[] = [];
  if (quality.allowed) parts.push(quality.allowed.length ? t("videoClarity.allowed", { qualities: quality.allowed.map(concreteQuality).join(", ") }) : t("videoClarity.noneAllowed"));
  if (quality.cutoff) parts.push(t("videoClarity.cutoff", { quality: concreteQuality(quality.cutoff) }));
  if (typeof quality.upgradesAllowed === "boolean") parts.push(t(quality.upgradesAllowed ? "videoClarity.upgradesOn" : "videoClarity.upgradesOff"));
  return parts.length ? parts.join(" · ") : null;
}

export function plainSubtitleLine(profile: PlainSubtitleProfile | undefined): string | null {
  if (!profile || !Array.isArray(profile.requirements)) return null;
  if (!profile.requirements.length) return t("videoClarity.noRequirements");
  const parts = profile.requirements.flatMap((value: unknown) => {
    if (!value || typeof value !== "object") return [];
    const row = value as Record<string, unknown>;
    if (typeof row.language !== "string" || !row.language.trim()) return [];
    const conditions: string[] = [];
    for (const field of ["forced", "hearingImpaired"] as const) {
      const mode = row[field];
      if (mode === "no" || mode === "also" || mode === "only") conditions.push(t(field === "forced" ? "videoClarity.forced" : "videoClarity.hearing", { mode: t(`heroLanguage.mode.${mode}`) }));
    }
    if (typeof row.minScore === "number" && Number.isFinite(row.minScore)) conditions.push(t("videoClarity.subtitleMin", { score: row.minScore }));
    if (typeof row.cutoffScore === "number" && Number.isFinite(row.cutoffScore)) conditions.push(t("videoClarity.subtitleCutoff", { score: row.cutoffScore }));
    return [`${row.language.toUpperCase()}${conditions.length ? ` (${conditions.join(", ")})` : ""}`];
  });
  if (!parts.length) return null;
  const result = [t("videoClarity.subtitlePreferences", { languages: parts.join("; ") })];
  if (Array.isArray(profile.audioExclusions) && profile.audioExclusions.length) result.push(t("videoClarity.audioExclusions", { languages: profile.audioExclusions.filter((value): value is string => typeof value === "string").map(value => value.toUpperCase()).join(", ") }));
  if (profile.equivalences && typeof profile.equivalences === "object" && !Array.isArray(profile.equivalences)) {
    const mappings = Object.entries(profile.equivalences).flatMap(([language, values]) => Array.isArray(values) && values.every(value => typeof value === "string") && values.length ? [`${language.toUpperCase()} ← ${values.map(value => value.toUpperCase()).join(", ")}`] : []);
    if (mappings.length) result.push(t("videoClarity.equivalences", { languages: mappings.join("; ") }));
  }
  return result.join(" · ");
}

/**
 * FS056: how much room the whole title will roughly need in this slot — the profile's size at its
 * cutoff times the number of episodes (one for a film) — against the free space of the target root.
 * Null when the profile has no size preference or the episode count is unknown: no number is
 * invented. `fits` is null when the root reports no free space.
 */
export function plainSpaceEstimate(
  slot: Pick<AddRepresentationSlot, "qualityProfileId">,
  domain: AddTitleDomain,
  qualityProfiles: readonly PlainQualityProfile[],
  episodeCount: number | null,
  freeBytes: number | null | undefined
): { text: string; fits: boolean | null } | null {
  const quality = slot.qualityProfileId === null
    ? qualityProfiles.find((profile) => profile.isDefault)
    : qualityProfiles.find((profile) => profile.id === slot.qualityProfileId);
  if (!quality?.cutoff) return null;
  const perItem = estimatedBytes(quality.sizeLimits?.[quality.cutoff], domain);
  const count = domain === "movie" ? 1 : episodeCount;
  if (!perItem || !count || count < 1) return null;
  const total = perItem * count;
  const free = typeof freeBytes === "number" && Number.isFinite(freeBytes) && freeBytes >= 0 ? freeBytes : null;
  const need = domain === "movie"
    ? t("addPlain.spaceMovie", { size: formatBytes(total) })
    : t("addPlain.spaceSeries", { size: formatBytes(total), count });
  if (free === null) return { text: need, fits: null };
  return {
    text: `${need} · ${t(total <= free ? "addPlain.spaceFits" : "addPlain.spaceShort", { free: formatBytes(free) })}`,
    fits: total <= free,
  };
}

export function plainSlotLine(
  slot: Pick<AddRepresentationSlot, "qualityProfileId" | "lifecycle">,
  domain: AddTitleDomain,
  qualityProfiles: readonly PlainQualityProfile[],
  subtitleProfiles: readonly PlainSubtitleProfile[]
): string | null {
  const parts: string[] = [];
  const quality = slot.qualityProfileId === null
    ? qualityProfiles.find((profile) => profile.isDefault)
    : qualityProfiles.find((profile) => profile.id === slot.qualityProfileId);
  const qualityLine = plainQualityLine(quality);
  if (qualityLine) parts.push(qualityLine);
  if (quality?.cutoff) {
    const bytes = estimatedBytes(quality.sizeLimits?.[quality.cutoff], domain);
    if (bytes) parts.push(t(domain === "movie" ? "addPlain.sizePerMovie" : "addPlain.sizePerEpisode", { size: formatBytes(bytes) }));
  }
  const lifecycle = slot.lifecycle;
  if (lifecycle?.subtitlesEnabled === false) {
    parts.push(t("addPlain.noSubtitles"));
  } else {
    const subtitle = lifecycle?.subtitleProfileId
      ? subtitleProfiles.find((profile) => profile.id === lifecycle.subtitleProfileId)
      : subtitleProfiles.find((profile) => profile.isDefault);
    const subtitleLine = plainSubtitleLine(subtitle);
    if (subtitleLine) parts.push(subtitleLine);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export interface PlainRootFolder {
  id: string;
  label: string;
  domain?: string;
  created_at?: string;
  freeBytes?: number | null;
  totalBytes?: number | null;
}

/**
 * VI061: the root a slot places new files in. A slot without its own root uses the domain's
 * default, which the server defines as the domain's oldest root.
 */
export function targetRoot<T extends PlainRootFolder>(roots: readonly T[], rootFolderId: string | null, domain: AddTitleDomain): T | undefined {
  if (rootFolderId !== null) return roots.find((root) => root.id === rootFolderId);
  const own = roots.filter((root) => root.domain === undefined || root.domain === domain);
  return [...own].sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""))[0];
}
