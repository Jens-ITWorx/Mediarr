import {
  releaseRestrictionScopeSchema,
  releaseRestrictionSpecSchema,
  type ReleaseRestrictionMode,
  type ReleaseRestrictionSpec,
} from "@mediarr/contracts";

export type RestrictionDraftScopeType =
  | ""
  | "global"
  | "profile"
  | "domain"
  | "tag"
  | "entity"
  | "representation";

export interface ReleaseRestrictionDraft {
  name: string;
  enabled: boolean;
  mode: ReleaseRestrictionMode;
  scopeType: RestrictionDraftScopeType;
  scopeId: string;
  alternatives: { type: "phrase" | "regex"; value: string; flags: "" | "i" }[];
  preferenceScore: number;
}

export interface ReleaseRestrictionDraftIssue {
  field: string;
  message: string;
}

export type ReleaseRestrictionDraftValidation =
  | { valid: true; spec: ReleaseRestrictionSpec; issues: [] }
  | { valid: false; spec: null; issues: ReleaseRestrictionDraftIssue[] };

export { parseReleaseRestrictionProfileFilter } from "./release-restriction-filter.js";

export function newReleaseRestrictionDraft(profileId: string | null): ReleaseRestrictionDraft {
  const selectedProfile = profileId?.toLowerCase() ?? "";
  const profileScope = releaseRestrictionScopeSchema.safeParse({
    type: "profile",
    id: selectedProfile,
  });

  return {
    name: "",
    enabled: false,
    mode: "reject",
    scopeType: profileScope.success ? "profile" : "global",
    scopeId: profileScope.success ? selectedProfile : "",
    alternatives: [{ type: "phrase", value: "", flags: "" }],
    preferenceScore: 0,
  };
}

function scopeForDraft(draft: ReleaseRestrictionDraft): unknown {
  switch (draft.scopeType) {
    case "global":
      return { type: "global", id: null };
    case "profile":
      return { type: "profile", id: draft.scopeId };
    case "domain":
      return { type: "domain", id: draft.scopeId };
    case "tag":
      return { type: "tag", id: draft.scopeId };
    case "entity":
      return { type: "entity", id: draft.scopeId };
    case "representation":
      return { type: "representation", id: draft.scopeId.trim() };
    default:
      return undefined;
  }
}

export function validateReleaseRestrictionDraft(
  draft: ReleaseRestrictionDraft
): ReleaseRestrictionDraftValidation {
  const candidate = {
    name: draft.name,
    enabled: draft.enabled,
    mode: draft.mode,
    scope: scopeForDraft(draft),
    alternatives: draft.alternatives.map((alternative) =>
      alternative.type === "phrase"
        ? { type: "phrase" as const, value: alternative.value }
        : { type: "regex" as const, value: alternative.value, flags: alternative.flags }
    ),
    preferenceScore: draft.preferenceScore,
  };
  const parsed = releaseRestrictionSpecSchema.safeParse(candidate);
  if (parsed.success) return { valid: true, spec: parsed.data, issues: [] };

  return {
    valid: false,
    spec: null,
    issues: parsed.error.issues.map((issue) => ({
      field: issue.path.map(String).join(".") || "rule",
      message: issue.message,
    })),
  };
}

/** The most alternatives one rule may hold (the contract's own limit). */
export const RESTRICTION_ALTERNATIVE_LIMIT = 32;
const PHRASE_MAX_LENGTH = 200;

/**
 * ST037: a typed or pasted list becomes separate phrases. Commas, semicolons and line breaks
 * separate terms; blanks and repeats (case-insensitive) are dropped and each term is trimmed.
 */
export function splitPhraseList(text: string): string[] {
  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const raw of text.split(/[,;\r\n]+/)) {
    const phrase = raw.trim().slice(0, PHRASE_MAX_LENGTH);
    const key = phrase.toLocaleLowerCase();
    if (!phrase || seen.has(key)) continue;
    seen.add(key);
    phrases.push(phrase);
  }
  return phrases;
}

/**
 * ST037: put `phrases` in place of the phrase at `index` and right after it. A phrase the rule
 * already contains is not added twice and the rule never exceeds its alternative limit; `dropped`
 * says how many terms did not fit, so the editor can say so instead of losing them silently.
 */
export function insertPhrases(
  alternatives: ReleaseRestrictionDraft["alternatives"],
  index: number,
  phrases: readonly string[]
): { alternatives: ReleaseRestrictionDraft["alternatives"]; dropped: number } {
  const others = alternatives.filter((_, itemIndex) => itemIndex !== index);
  const existing = new Set(
    others
      .filter((alternative) => alternative.type === "phrase")
      .map((alternative) => alternative.value.trim().toLocaleLowerCase())
      .filter(Boolean)
  );
  const fresh = phrases.filter((phrase) => !existing.has(phrase.toLocaleLowerCase()));
  const room = Math.max(0, RESTRICTION_ALTERNATIVE_LIMIT - others.length);
  const accepted = fresh.slice(0, room);
  const inserted = accepted.map((value) => ({ type: "phrase" as const, value, flags: "" as const }));
  const at = Math.min(Math.max(0, index), others.length);
  const next = [...others.slice(0, at), ...inserted, ...others.slice(at)];
  return {
    alternatives: next.length ? next : [{ type: "phrase", value: "", flags: "" }],
    dropped: fresh.length - accepted.length,
  };
}

/**
 * ST039: well-known reject sets as a starting draft. Each one is a word-bounded, case-insensitive
 * pattern, because a plain substring such as "TS" would also match ordinary titles. A preset only
 * fills a disabled draft: nothing is saved until the operator has looked at it and pressed Save.
 */
export type RestrictionPresetId = "camTs" | "upscaled" | "hardcodedSubs";
export const RESTRICTION_PRESETS: readonly {
  id: RestrictionPresetId;
  patterns: readonly string[];
}[] = [
  {
    id: "camTs",
    patterns: [
      "\\b(cam|camrip|hdcam|hqcam)\\b",
      "\\b(ts|hdts|telesync|pdvd|predvd)\\b",
      "\\b(tc|hdtc|telecine)\\b",
    ],
  },
  { id: "upscaled", patterns: ["\\b(upscaled?|ai[ ._-]?upscaled?)\\b"] },
  { id: "hardcodedSubs", patterns: ["\\b(hc|hardsubs?|hardcoded)\\b"] },
];

export function presetReleaseRestrictionDraft(
  presetId: RestrictionPresetId,
  name: string,
  profileId: string | null
): ReleaseRestrictionDraft {
  const preset = RESTRICTION_PRESETS.find((entry) => entry.id === presetId);
  return {
    ...newReleaseRestrictionDraft(profileId),
    name: name.slice(0, 120),
    enabled: false,
    mode: "reject",
    alternatives: (preset?.patterns ?? []).map((value) => ({
      type: "regex" as const,
      value,
      flags: "i" as const,
    })),
  };
}
