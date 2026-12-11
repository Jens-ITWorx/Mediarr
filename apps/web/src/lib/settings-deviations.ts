import type { SettingsSection, SettingsSectionId } from "../pages/settings-sections.js";

/**
 * ST007/ST008: settings that differ from the shipped default, as GET /settings/deviations reports
 * them. Only `covered` sections are compared; for the others Mediarr ships no default to compare
 * with, which the directory says instead of calling them unchanged.
 */
export interface SettingDeviation {
  section: SettingsSectionId;
  key: string;
  current: string;
  standard: string;
}

export interface DeviationsResponse {
  deviations: SettingDeviation[];
  covered: string[];
}

export function deviationCounts(response: DeviationsResponse | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const deviation of response?.deviations ?? [])
    counts.set(deviation.section, (counts.get(deviation.section) ?? 0) + 1);
  return counts;
}

/** With "only changed" on, keep sections that have at least one deviation. */
export function onlyChangedSections<T extends Pick<SettingsSection, "id">>(
  sections: readonly T[],
  counts: ReadonlyMap<string, number>,
  onlyChanged: boolean
): T[] {
  return onlyChanged ? sections.filter((section) => (counts.get(section.id) ?? 0) > 0) : [...sections];
}

/** The shipped defaults the editors show next to a field (mirrors the server's own constants). */
export const SHIPPED_DEFAULTS = {
  mfaPolicy: "optional",
  mfaOutsideLan: false,
  backupKeepDaily: 14,
  backupKeepWeekly: 0,
  backupTime: null as string | null,
} as const;

/** True when a value differs from its shipped default (empty text and null both mean "none"). */
export function differsFromDefault(value: unknown, standard: unknown): boolean {
  const norm = (input: unknown) => (input === "" || input === undefined ? null : input);
  return norm(value) !== norm(standard);
}
