import { z } from "zod";
export const qualityProfileImpactDraftSchema=z.object({
  allowed:z.array(z.string().min(1).max(64)).min(1).max(64).optional(),cutoff:z.string().min(1).max(64).optional(),
  qualityGroups:z.array(z.array(z.string().min(1).max(64)).max(64)).max(64).nullable().optional(),upgradesAllowed:z.boolean().optional(),
  minFormatScore:z.number().finite().optional(),cutoffFormatScore:z.number().finite().nullable().optional(),
  formatScores:z.record(z.string().min(1).max(200),z.number().finite()).refine(value=>Object.keys(value).length<=256).optional(),
}).strict();
export const qualityProfileImpactRequestSchema=z.object({profileId:z.string().uuid(),expectedUpdatedAt:z.string().datetime().optional(),draft:qualityProfileImpactDraftSchema}).strict();
const count=z.number().int().nonnegative(),confidence=z.enum(["known","estimated","unknown"]),amount=z.object({value:count,confidence}).strict();
const policy=z.object({profileId:z.string().uuid(),allowed:z.array(z.string()),cutoff:z.string(),upgradesAllowed:z.boolean(),qualityGroups:z.array(z.array(z.string())).nullable(),minFormatScore:z.number().finite(),cutoffFormatScore:z.number().finite().nullable(),formatScores:z.record(z.string(),z.number().finite())}).strict();
export const qualityProfileImpactSearchesSchema=z.object({
  upgradeTargetsBefore:count,upgradeTargetsAfter:count,newlyEligible:count,noLongerEligible:count,complete:z.boolean(),sampleNewlyEligible:z.array(z.string()).max(20),sampleNoLongerEligible:z.array(z.string()).max(20),
  scope:z.literal("bounded-current-video-candidates"),scanned:count.max(400),scanLimit:z.literal(400),unknownBefore:count,unknownAfter:count,
}).strict().refine(value=>value.unknownBefore<=value.scanned && value.unknownAfter<=value.scanned && value.newlyEligible<=value.upgradeTargetsAfter && value.noLongerEligible<=value.upgradeTargetsBefore && value.sampleNewlyEligible.length<=value.newlyEligible && value.sampleNoLongerEligible.length<=value.noLongerEligible && new Set(value.sampleNewlyEligible).size===value.sampleNewlyEligible.length && new Set(value.sampleNoLongerEligible).size===value.sampleNoLongerEligible.length,"Incoherent bounded impact counts");
export const qualityProfileImpactResponseSchema=z.object({binding:z.object({profileId:z.string().uuid(),updatedAt:z.string().datetime(),draft:qualityProfileImpactDraftSchema}).strict(),impact:z.object({
  area:z.literal("quality-profile"),before:policy,after:policy,affectedEntities:amount,existingFiles:amount,
  estimatedOps:z.object({hardlinkPreservingMoves:count,crossDeviceCopies:count,collisions:count,confidence:z.enum(["estimated","unknown"])}).strict(),estimatedDataMovementBytes:amount,
  rollback:z.object({possible:z.boolean(),note:z.string()}).strict(),searches:qualityProfileImpactSearchesSchema,
}).strict()}).strict().refine(value=>value.binding.profileId===value.impact.before.profileId && value.binding.profileId===value.impact.after.profileId && value.impact.affectedEntities.value===value.impact.searches.newlyEligible+value.impact.searches.noLongerEligible,"Mismatched profile impact binding");
export type QualityProfileImpactResponse=z.infer<typeof qualityProfileImpactResponseSchema>;
export type QualityProfileImpactDraft=z.infer<typeof qualityProfileImpactDraftSchema>;
