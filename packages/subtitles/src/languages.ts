/**
 * Language requirement semantics (Bazarr-class): forced/HI each support "no" (exclude),
 * "also" (either), "only" (require); regional/custom equivalence maps let pt-BR satisfy pt;
 * audio exclusions skip requirements the audio track already covers.
 */

export type FlagMode = "no" | "also" | "only";

export interface SubtitleRequirement {
  language: string; // canonical lowercase tag ("en", "pt-br")
  forced: FlagMode;
  hearingImpaired: FlagMode;
  /** stop upgrading at this score */
  cutoffScore: number;
  /** never accept below this score */
  minScore: number;
}

export interface LanguageProfile {
  id: string;
  name: string;
  requirements: SubtitleRequirement[];
  /** audio languages that make a same-language subtitle unnecessary */
  audioExclusions: string[];
  /** equivalence: requirement language → acceptable actual languages */
  equivalences: Record<string, string[]>;
}

export interface SubtitleFacts {
  language: string;
  forced: boolean;
  hearingImpaired: boolean;
}

export function languageMatches(
  requirementLanguage: string,
  actual: string,
  equivalences: Record<string, string[]>
): boolean {
  const req = requirementLanguage.toLowerCase();
  const act = actual.toLowerCase();
  if (req === act) return true;
  const acceptable = equivalences[req] ?? [];
  if (acceptable.map((l) => l.toLowerCase()).includes(act)) return true;
  // base-language fallback: "pt" accepts "pt-br" only when explicitly mapped — but a regional
  // requirement always accepts its own exact base form when mapped the other way
  return false;
}

/** The requested tag expresses preference; equivalences only allow fallbacks, never relabel them. */
export function isPreferredSubtitleVariant(requirementLanguage: string, actual: string): boolean {
  return requirementLanguage.toLowerCase() === actual.toLowerCase();
}

/** A query's requested language is not proof of a result's language or regional variant. */
export function providerReportedSubtitleLanguage(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 32) return null;
  const language = value.trim().toLowerCase();
  return /^[a-z]{2,8}(?:-[a-z0-9]{2,8})?$/.test(language) ? language : null;
}

export function flagSatisfies(mode: FlagMode, actual: boolean): boolean {
  if (mode === "no") return !actual;
  if (mode === "only") return actual;
  return true; // "also"
}

/** Does an existing subtitle satisfy a requirement? */
export function satisfiesRequirement(
  requirement: SubtitleRequirement,
  facts: SubtitleFacts,
  equivalences: Record<string, string[]>
): boolean {
  return (
    languageMatches(requirement.language, facts.language, equivalences) &&
    flagSatisfies(requirement.forced, facts.forced) &&
    flagSatisfies(requirement.hearingImpaired, facts.hearingImpaired)
  );
}

/** Is a requirement moot because the audio already speaks that language? */
export function excludedByAudio(
  requirement: SubtitleRequirement,
  audioLanguages: string[],
  profile: Pick<LanguageProfile, "audioExclusions" | "equivalences">
): boolean {
  if (requirement.forced === "only") return false; // forced subs matter regardless of audio
  return audioLanguages.some(
    (audio) =>
      profile.audioExclusions.map((l) => l.toLowerCase()).includes(audio.toLowerCase()) &&
      languageMatches(requirement.language, audio, profile.equivalences)
  );
}
