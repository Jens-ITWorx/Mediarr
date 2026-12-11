import { z } from "zod";

export const RELEASE_RESTRICTION_LIMIT = 256;
export const RELEASE_RESTRICTION_TITLE_LIMIT = 16 * 1024;

export const releaseRestrictionModeSchema = z.enum(["reject", "require", "prefer"]);
export type ReleaseRestrictionMode = z.infer<typeof releaseRestrictionModeSchema>;
export const releaseRestrictionDomainSchema = z.enum([
  "movie",
  "series",
  "anime",
  "book",
  "audiobook",
  "comic",
  "music",
]);

export const releaseRestrictionScopeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("global"), id: z.null() }),
  z.strictObject({ type: z.literal("profile"), id: z.uuid() }),
  z.strictObject({ type: z.literal("domain"), id: releaseRestrictionDomainSchema }),
  z.strictObject({ type: z.literal("tag"), id: z.string().regex(/^[1-9]\d{0,9}$/) }),
  // A representation slot key (e.g. 2160p): applies only to decisions made for that slot.
  z.strictObject({
    type: z.literal("representation"),
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[^\s\u0000-\u001f\u007f]+$/),
  }),
  z.strictObject({
    type: z.literal("entity"),
    // Current indexed target kinds plus Music album/artist (Soulseek); existence is checked
    // against current DB records.
    id: z
      .string()
      .max(200)
      .regex(
        /^(?:(?:movie|series|episode|book-work|book-edition|audiobook-edition|comic-issue|comic-volume|comic-series|album|artist):[^:\s]+|season:[^:\s]+:\d{1,4})$/
      ),
  }),
]);
export type ReleaseRestrictionScope = z.infer<typeof releaseRestrictionScopeSchema>;

export const releaseRestrictionAlternativeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("phrase"), value: z.string().trim().min(1).max(200) }),
  z.strictObject({
    type: z.literal("regex"),
    value: z.string().min(1).max(512),
    flags: z.enum(["", "i"]).default(""),
  }),
]);
export type ReleaseRestrictionAlternative = z.infer<typeof releaseRestrictionAlternativeSchema>;

/** Browser-safe shape validation. Bounded RE2 compilation is a server/engine boundary. */
export const releaseRestrictionSpecSchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^\u0000-\u001f\u007f]+$/),
    enabled: z.boolean(),
    mode: releaseRestrictionModeSchema,
    scope: releaseRestrictionScopeSchema,
    alternatives: z.array(releaseRestrictionAlternativeSchema).min(1).max(32),
    preferenceScore: z.number().int().min(0).max(1000),
  })
  .superRefine((spec, ctx) => {
    if (spec.mode === "prefer" ? spec.preferenceScore < 1 : spec.preferenceScore !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["preferenceScore"],
        message: "Prefer requires a score from 1 to 1000; Reject and Require use zero",
      });
    }
  });
export type ReleaseRestrictionSpec = z.infer<typeof releaseRestrictionSpecSchema>;

export interface ReleaseRestrictionEvidence {
  ruleId: string;
  ruleName: string;
  version: number | null;
  mode: ReleaseRestrictionMode | null;
  scope: ReleaseRestrictionScope | null;
  configurationDigest: string;
  status: "matched" | "missing" | "invalid";
  alternatives: { index: number; type: ReleaseRestrictionAlternative["type"]; matched: boolean }[];
  preferenceScore: number;
  reason?: string;
}

export interface ReleaseRestrictionEvaluation {
  evidence: ReleaseRestrictionEvidence[];
  preferenceScore: number;
  rejections: string[];
}

export interface ReleaseRestrictionDto {
  id: string;
  name: string;
  enabled: boolean;
  version: number;
  spec: ReleaseRestrictionSpec | null;
  scope: ReleaseRestrictionScope | null;
  createdAt: string;
  updatedAt: string;
  invalidReason?: string;
  bindingStatus?: "valid" | "missing" | "invalid";
}

export interface ReleaseRestrictionListResponse {
  rules: ReleaseRestrictionDto[];
  coverage: "indexed";
  limit: number;
  total: number;
  nextOffset: number | null;
}

export interface ReleaseRestrictionContext {
  resourceRefs: string[];
  domains: string[];
  tagIds: number[];
  profileId: string;
  /** The representation slot the decision is for; null when it is not slot-scoped. */
  representationSlot?: string | null;
}
