import { videoLanguageEvidencePageSchema, type VideoLanguageEvidencePage } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

export const HERO_LANGUAGE_MAX_PAGES = 20;
type Group = VideoLanguageEvidencePage["groups"][number];
const requirementKey = (value: Group["requirements"][number]) => JSON.stringify([value.language, value.forced, value.hearingImpaired]);
const policyKey = (group: Group) => JSON.stringify([group.slot, group.qualityProfile, group.subtitlePolicy,
  group.requirements.map(requirementKey).sort()]);
const tag = (value: string) => value.trim().toLowerCase().replaceAll("_", "-");

export function readHeroLanguageEvidence(value: unknown, kind: "movie" | "series", id: string, cursor: string | null): VideoLanguageEvidencePage {
  const parsed = videoLanguageEvidencePageSchema.safeParse(value);
  if (!parsed.success || parsed.data.kind !== kind || parsed.data.id !== id || parsed.data.slot !== null || parsed.data.cursor !== cursor ||
    parsed.data.groups.some(group => new Set(group.requirements.map(requirementKey)).size !== group.requirements.length ||
      new Set(group.audio.map(audio => audio.language)).size !== group.audio.length ||
      group.audio.some(audio => tag(audio.language) === "nl-be" && !audio.rawTags.some(raw => tag(raw) === "nl-be"))))
    throw new Error(t("heroLanguage.invalidEvidence"));
  return parsed.data;
}

export function heroLanguageNextCursor(page: VideoLanguageEvidencePage, pages: readonly VideoLanguageEvidencePage[]): string | undefined {
  const earlier = pages.slice(0, -1);
  if ((earlier.length > 0 && earlier[earlier.length - 1]!.nextCursor !== page.cursor) ||
    (page.nextCursor !== null && (page.nextCursor === page.cursor || earlier.some(previous => previous.cursor === page.nextCursor || previous.nextCursor === page.nextCursor))) ||
    earlier.some(previous => previous.versionProfile?.id !== page.versionProfile?.id || previous.groups.some(old =>
      page.groups.some(group => old.id === group.id && policyKey(old) !== policyKey(group)))))
    throw new Error(t("heroLanguage.invalidEvidence"));
  return page.nextCursor ?? undefined;
}

/** Every number describes loaded file/slot targets, never episodes or whole-title completeness. */
export function heroLanguageWindow(pages: readonly VideoLanguageEvidencePage[]) {
  const groups = new Map<string, Group>();
  for (const page of pages) for (const group of page.groups) {
    const previous = groups.get(group.id);
    if (!previous) { groups.set(group.id, structuredClone(group)); continue; }
    for (const key of Object.keys(previous.counts) as (keyof Group["counts"])[]) previous.counts[key] += group.counts[key];
    for (const audio of group.audio) {
      const existing = previous.audio.find(row => row.language === audio.language);
      if (existing) { existing.recordedTargets += audio.recordedTargets; existing.rawTags = [...new Set([...existing.rawTags, ...audio.rawTags])]; }
      else previous.audio.push(structuredClone(audio));
    }
    for (const requirement of group.requirements) {
      const existing = previous.requirements.find(row => requirementKey(row) === requirementKey(requirement));
      if (!existing) { previous.requirements.push(structuredClone(requirement)); continue; }
      for (const key of ["presentTargets", "missingTargets", "unknownTargets", "audioExcludedTargets", "belowCutoffTargets"] as const) existing[key] += requirement[key];
    }
  }
  return { groups: [...groups.values()], scanned: pages.reduce((count, page) => count + page.scannedTargets, 0),
    complete: pages.length > 0 && pages[pages.length - 1]!.complete, windowed: pages.length > 0 && pages[0]!.cursor !== null,
    versionProfile: pages[pages.length - 1]?.versionProfile ?? null };
}

export function heroLanguageLabel(value: string): string {
  const normalized = tag(value);
  if (["nl", "dut", "nld"].includes(normalized)) return t("heroLanguage.dutch");
  if (normalized === "nl-be") return t("heroLanguage.dutchBelgium");
  return normalized.toUpperCase();
}
