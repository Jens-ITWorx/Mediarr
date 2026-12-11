/**
 * SN073, SN077: the onboarding checklist remembers two things in this browser — whether the
 * household uses Seerr (no: the step leaves the list) — and opens at the first unfinished step.
 */
export type SeerrAnswer = "yes" | "no" | null;
const SEERR_KEY = "mediarr.onboarding.seerr";

export function readSeerrAnswer(): SeerrAnswer {
  try {
    const value = localStorage.getItem(SEERR_KEY);
    return value === "yes" || value === "no" ? value : null;
  } catch {
    return null;
  }
}

export function storeSeerrAnswer(answer: "yes" | "no"): void {
  try {
    localStorage.setItem(SEERR_KEY, answer);
  } catch {
    /* private mode: asked again next time */
  }
}

/**
 * The step to resume at: the first required step not done yet, but only once something is done
 * (a fresh install simply starts at the top). Null when everything required is done.
 */
export function resumeStep<K extends string>(steps: readonly { key: K; done: boolean }[]): K | null {
  if (!steps.some((step) => step.done)) return null;
  return steps.find((step) => !step.done)?.key ?? null;
}

/**
 * SN070: the chosen first-run track (New, Restore, Migrate, Rebuild) is kept in this browser and
 * hides checklist steps that do not apply to it. The three core steps (indexers, download clients,
 * library) always stay: every track has to prove them. Hidden steps stay one click away.
 *  - restore: a backup brings back integrations, notification targets and Seerr personas;
 *  - migrate: integrations and notification targets are reviewed in the migration itself; Seerr is
 *    re-pointed to Mediarr and stays;
 *  - rebuild: rebuilding the library from files leaves the settings as they are.
 */
export type OnboardingTrack = "new" | "restore" | "migrate" | "rebuild";
export type OnboardingStepKey = "indexers" | "clients" | "seerr" | "integrations" | "library" | "notifications";
export const ONBOARDING_TRACKS: readonly OnboardingTrack[] = ["new", "restore", "migrate", "rebuild"];
const TRACK_KEY = "mediarr.onboarding.track";
const HIDDEN_BY_TRACK: Record<OnboardingTrack, readonly OnboardingStepKey[]> = {
  new: [],
  restore: ["seerr", "integrations", "notifications"],
  migrate: ["integrations", "notifications"],
  rebuild: ["seerr", "integrations", "notifications"],
};

export function readOnboardingTrack(): OnboardingTrack | null {
  try {
    const value = localStorage.getItem(TRACK_KEY);
    return ONBOARDING_TRACKS.includes(value as OnboardingTrack) ? (value as OnboardingTrack) : null;
  } catch {
    return null;
  }
}

export function storeOnboardingTrack(track: OnboardingTrack | null): void {
  try {
    if (track) localStorage.setItem(TRACK_KEY, track);
    else localStorage.removeItem(TRACK_KEY);
  } catch {
    /* private mode: the choice lasts for this page load */
  }
}

/** The steps a track hides; no track (or "show all") hides nothing. */
export function hiddenOnboardingSteps(track: OnboardingTrack | null, showAll = false): readonly OnboardingStepKey[] {
  return !track || showAll ? [] : HIDDEN_BY_TRACK[track];
}