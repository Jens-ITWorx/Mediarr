import type { ShadowDomainSummary } from "./shadow-summary.js";

/**
 * VI078: one media type's saved Shadow comparisons as two bars side by side: what the old stack
 * decided (every compared decision) and how many of those Mediarr would have decided the same way.
 * The gap between the bars is the difference, also given as a number. Nothing compared means no
 * bars: an empty week is not agreement.
 */
export interface ShadowBars {
  oldStack: number;
  sameInMediarr: number;
  different: number;
  other: number;
  /** 0..1 of the old-stack bar */
  sameFraction: number;
}

export function shadowBars(domain: Pick<ShadowDomainSummary, "compared" | "same" | "different" | "other">): ShadowBars | null {
  if (domain.compared <= 0) return null;
  return {
    oldStack: domain.compared,
    sameInMediarr: domain.same,
    different: domain.different,
    other: domain.other,
    sameFraction: Math.max(0, Math.min(1, domain.same / domain.compared)),
  };
}
