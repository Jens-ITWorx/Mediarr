import { z } from "zod";

export const libraryProfileImpactFlagsSchema = z.object({ missing:z.boolean(), upgrade:z.boolean(), unknown:z.boolean() }).strict();
/** Selected title counts overlap: a series can have both missing and below-cutoff slots. */
export const libraryProfileImpactSchema = z.object({ before:libraryProfileImpactFlagsSchema, after:libraryProfileImpactFlagsSchema }).strict();
export type LibraryProfileImpact = z.infer<typeof libraryProfileImpactSchema>;
export const libraryProfileImpactSummarySchema = z.object({
  evaluatedTitles:z.number().int().min(0).max(100), blockedTitles:z.number().int().min(0).max(100), unknownTitles:z.number().int().min(0).max(100),
  missingAfterTitles:z.number().int().min(0).max(100), upgradeAfterTitles:z.number().int().min(0).max(100), newlyMissingTitles:z.number().int().min(0).max(100), newlyUpgradeTitles:z.number().int().min(0).max(100),
}).strict().refine(v=>v.evaluatedTitles+v.blockedTitles<=100 && v.unknownTitles<=v.evaluatedTitles && v.missingAfterTitles<=v.evaluatedTitles && v.upgradeAfterTitles<=v.evaluatedTitles && v.newlyMissingTitles<=v.missingAfterTitles && v.newlyUpgradeTitles<=v.upgradeAfterTitles,"Inconsistent selected-title impact");
export type LibraryProfileImpactSummary = z.infer<typeof libraryProfileImpactSummarySchema>;
