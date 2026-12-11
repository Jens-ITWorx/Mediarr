import { t } from "../i18n/messages.js";
import type { AddRepresentationProfile } from "./add-representation-profile.js";
import type { PlainQualityProfile, PlainSubtitleProfile } from "./add-profile-plain.js";
import type { SeriesOptionsSnapshot } from "@mediarr/contracts";

export interface HeroQualityProfile extends PlainQualityProfile { name: string }
export interface HeroSubtitleProfile extends PlainSubtitleProfile { name: string }
export interface HeroProfileCatalogs { setups: AddRepresentationProfile[]; qualities: HeroQualityProfile[]; subtitles: HeroSubtitleProfile[] }
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const unique = (rows: readonly { id: string }[]) => new Set(rows.map(row => row.id)).size === rows.length;
const modes = new Set(["no", "also", "only"]);

/** Validate facts used by the summary. Unknown profiles stay unknown; IDs are never guessed. */
export function readHeroProfileCatalogs(setupInput: unknown, qualityInput: unknown, subtitleInput: unknown, kind: "movie" | "series"): HeroProfileCatalogs {
  const invalid = (): never => { throw new Error(t("videoClarity.invalidEvidence")); };
  const rows = (input: unknown): unknown[] => record(input) && Array.isArray(input.profiles) ? input.profiles : invalid();
  const setups = rows(setupInput).map(value => {
    if (!record(value) || !text(value.id) || !text(value.name) || value.domain !== kind || typeof value.isDefault !== "boolean" || !text(value.updatedAt) || !Array.isArray(value.slots)) return invalid();
    const keys = new Set<string>();
    for (const slot of value.slots) {
      if (!record(slot) || !text(slot.key) || keys.has(slot.key) || typeof slot.label !== "string" || !(slot.qualityProfileId === null || text(slot.qualityProfileId)) || !(slot.rootFolderId === null || text(slot.rootFolderId))) return invalid();
      keys.add(slot.key);
      if (slot.lifecycle !== undefined && slot.lifecycle !== null && (!record(slot.lifecycle) || (slot.lifecycle.subtitlesEnabled !== undefined && typeof slot.lifecycle.subtitlesEnabled !== "boolean") || !(slot.lifecycle.subtitleProfileId === undefined || slot.lifecycle.subtitleProfileId === null || text(slot.lifecycle.subtitleProfileId)))) return invalid();
    }
    return value as unknown as AddRepresentationProfile;
  });
  const qualities = rows(qualityInput).map(value => {
    if (!record(value) || !text(value.id) || !text(value.name) || typeof value.isDefault !== "boolean" || !Array.isArray(value.allowed) || !value.allowed.every(text) || new Set(value.allowed).size !== value.allowed.length || !text(value.cutoff) || typeof value.upgradesAllowed !== "boolean") return invalid();
    return value as unknown as HeroQualityProfile;
  });
  const subtitles = rows(subtitleInput).map(value => {
    if (!record(value) || !text(value.id) || !text(value.name) || typeof value.isDefault !== "boolean" || !Array.isArray(value.requirements) || !Array.isArray(value.audioExclusions) || !value.audioExclusions.every(text) || !record(value.equivalences) || !Object.values(value.equivalences).every(row => Array.isArray(row) && row.every(text))) return invalid();
    for (const row of value.requirements) if (!record(row) || !text(row.language) || !modes.has(String(row.forced)) || !modes.has(String(row.hearingImpaired)) || typeof row.minScore !== "number" || !Number.isFinite(row.minScore) || typeof row.cutoffScore !== "number" || !Number.isFinite(row.cutoffScore)) return invalid();
    return value as unknown as HeroSubtitleProfile;
  });
  if (!unique(setups) || !unique(qualities) || !unique(subtitles)) return invalid();
  return { setups, qualities, subtitles };
}

export function heroSetup(catalogs: HeroProfileCatalogs, assignment: string | null | undefined): AddRepresentationProfile | null {
  if (assignment === undefined) return null;
  return (assignment === null ? catalogs.setups.find(profile => profile.isDefault) : catalogs.setups.find(profile => profile.id === assignment)) ?? null;
}

/** Stored rule only. Null is not a boolean default; flags on existing episodes are separate. */
export function seriesMonitoringDescription(snapshot: SeriesOptionsSnapshot): string {
  if (snapshot.policyState === "legacy" || snapshot.policyState === "invalid") return t("videoClarity.monitorReview");
  return snapshot.storedMonitorMode === null ? t("series.optionsEdit.monitorUnspecified") : t(`series.optionsEdit.monitorMode.${snapshot.storedMonitorMode}`);
}
