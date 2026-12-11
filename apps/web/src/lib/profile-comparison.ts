import type { ProfileSemanticValues } from "./profile-semantic-diff.js";

/** Saved values required for ST016; deliberately not a claim of whole-profile equivalence. */
export interface ComparableProfile extends Pick<ProfileSemanticValues, "name" | "allowed" | "qualityGroups" | "cutoff" | "upgradesAllowed" | "minFormatScore" | "cutoffFormatScore" | "formatScores"> {
  id: string;
  archivedAt: string | null;
}
export interface ProfileComparisonSnapshot {
  profiles: ComparableProfile[];
  formats: { id: string; name: string }[];
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text) && new Set(value).size === value.length;

export function parseProfileComparison(value: unknown): ProfileComparisonSnapshot | null {
  if (!record(value) || !Array.isArray(value.profiles) || !Array.isArray(value.formats)) return null;
  const profiles: ComparableProfile[] = [];
  const formats: ProfileComparisonSnapshot["formats"] = [];
  const ids = new Set<string>();
  for (const row of value.profiles) {
    if (!record(row) || !text(row.id) || ids.has(row.id) || !text(row.name) ||
      !(row.archivedAt === null || text(row.archivedAt)) || !strings(row.allowed) || !text(row.cutoff) ||
      typeof row.upgradesAllowed !== "boolean" || !finite(row.minFormatScore) ||
      !(row.cutoffFormatScore === null || finite(row.cutoffFormatScore)) || !record(row.formatScores) ||
      !Object.entries(row.formatScores).every(([id, score]) => text(id) && finite(score))) return null;
    const groups = row.qualityGroups;
    if (groups !== null && (!Array.isArray(groups) || !groups.every(group => strings(group) && group.length > 0) ||
      new Set(groups.flat()).size !== groups.flat().length)) return null;
    ids.add(row.id);
    profiles.push({ id: row.id, name: row.name, archivedAt: row.archivedAt, allowed: [...row.allowed],
      cutoff: row.cutoff, upgradesAllowed: row.upgradesAllowed, minFormatScore: row.minFormatScore,
      cutoffFormatScore: row.cutoffFormatScore, formatScores: { ...row.formatScores } as Record<string, number>,
      qualityGroups: groups === null ? null : (groups as string[][]).map(group => [...group]) });
  }
  ids.clear();
  for (const row of value.formats) {
    if (!record(row) || !text(row.id) || ids.has(row.id) || !text(row.name)) return null;
    ids.add(row.id); formats.push({ id: row.id, name: row.name });
  }
  return { profiles, formats };
}

export type ProfileComparisonLabel = "profileCompare.allowed" | "profileCompare.cutoff" | "profileCompare.minimum" |
  "profileCompare.scoreCutoff" | "profileCompare.upgrades" | "profileCompare.ranking" | "profileCompare.formatScore";
export interface ProfileComparisonRow {
  id: string;
  label: ProfileComparisonLabel;
  formatId?: string;
  values: (string | number | boolean | null)[];
  differs: boolean;
}

/** Missing format weights mean zero in the existing release policy; null score cutoff is distinct. */
export function profileComparisonRows(profiles: readonly ComparableProfile[], formatIds: readonly string[] = []): ProfileComparisonRow[] {
  if (profiles.length < 2 || profiles.length > 3 || new Set(profiles.map(profile => profile.id)).size !== profiles.length) return [];
  const rows: ProfileComparisonRow[] = [];
  const add = (id: string, label: ProfileComparisonLabel, values: ProfileComparisonRow["values"], formatId?: string) => {
    rows.push({ id, label, values, differs: values.some(value => value !== values[0]), ...(formatId === undefined ? {} : { formatId }) });
  };
  // Allowed membership is a set; rank order is compared separately, preserving equivalent groups.
  add("allowed", "profileCompare.allowed", profiles.map(profile => [...profile.allowed].sort().join(", ")));
  add("cutoff", "profileCompare.cutoff", profiles.map(profile => profile.cutoff));
  add("minimum", "profileCompare.minimum", profiles.map(profile => profile.minFormatScore));
  add("score-cutoff", "profileCompare.scoreCutoff", profiles.map(profile => profile.cutoffFormatScore));
  add("upgrades", "profileCompare.upgrades", profiles.map(profile => profile.upgradesAllowed));
  add("ranking", "profileCompare.ranking", profiles.map(profile => profile.qualityGroups === null ? null
    : profile.qualityGroups.map(group => [...group].sort().join(" = ")).join(" → ")));
  for (const id of [...new Set([...formatIds, ...profiles.flatMap(profile => Object.keys(profile.formatScores))])].sort())
    add(`format:${id}`, "profileCompare.formatScore", profiles.map(profile => Object.prototype.hasOwnProperty.call(profile.formatScores, id) ? profile.formatScores[id]! : 0), id);
  return rows;
}

/** Unknown/deleted custom formats retain their actual IDs, including equal-name formats. */
export function comparisonFormatName(id: string, formats: readonly { id: string; name: string }[]): string {
  const format = formats.find(row => row.id === id);
  return !format ? id : formats.some(row => row.id !== id && row.name === format.name) ? `${format.name} (${id})` : format.name;
}
