import { z } from "zod";

export const duplicateAssessmentClassificationSchema = z.enum([
  "keep_distinct",
  "review_redundant_copy",
  "unresolved",
  "reopened",
]);
export const duplicateAssessmentReasonSchema = z.enum([
  "declared_variant",
  "different_edition",
  "different_rendition",
  "different_recording_context",
  "intentional_separate_copy",
  "possible_redundant_copy",
  "insufficient_evidence",
  "conflicting_evidence",
  "reopened",
]);
export type DuplicateAssessmentClassification = z.infer<
  typeof duplicateAssessmentClassificationSchema
>;
export type DuplicateAssessmentReason = z.infer<typeof duplicateAssessmentReasonSchema>;
export function isDuplicateAssessmentDecisionValid(
  classification: DuplicateAssessmentClassification,
  reason: DuplicateAssessmentReason
): boolean {
  return classification === "keep_distinct"
    ? [
        "declared_variant",
        "different_edition",
        "different_rendition",
        "different_recording_context",
        "intentional_separate_copy",
      ].includes(reason)
    : classification === "review_redundant_copy"
      ? reason === "possible_redundant_copy"
      : classification === "unresolved"
        ? reason === "insufficient_evidence" || reason === "conflicting_evidence"
        : reason === "reopened";
}
export const DUPLICATE_ASSESSMENT_MAX_GENERATION = 2_147_483_647;
const generation = z.number().int().min(1).max(DUPLICATE_ASSESSMENT_MAX_GENERATION);
const reviewFields = {
  assetIds: z.tuple([z.string().uuid(), z.string().uuid()]),
  evidenceRevision: z.string().regex(/^[a-f0-9]{64}$/),
  classification: duplicateAssessmentClassificationSchema,
  reasonCode: duplicateAssessmentReasonSchema,
  requestId: z.string().uuid(),
};
export const createDuplicateAssessmentSchema = z
  .object({
    ...reviewFields,
    expectedGeneration: generation.nullable(),
  })
  .strict()
  .refine(
    (body) =>
      body.assetIds[0] !== body.assetIds[1] &&
      isDuplicateAssessmentDecisionValid(body.classification, body.reasonCode) &&
      (body.classification !== "reopened" || body.expectedGeneration !== null),
    "Invalid pair assessment"
  );
export const reviewDuplicateAssessmentSchema = z
  .object({
    ...reviewFields,
    expectedGeneration: generation,
  })
  .strict()
  .refine(
    (body) =>
      body.assetIds[0] !== body.assetIds[1] &&
      isDuplicateAssessmentDecisionValid(body.classification, body.reasonCode),
    "Invalid pair assessment"
  );
export const duplicateAssessmentIdSchema = z.object({ id: z.string().uuid() }).strict();
export const duplicateAssessmentListQuerySchema = z
  .object({
    after: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  })
  .strict();
export const duplicateAssessmentHistoryQuerySchema = z
  .object({
    beforeGeneration: z.coerce
      .number()
      .int()
      .min(1)
      .max(DUPLICATE_ASSESSMENT_MAX_GENERATION)
      .optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  })
  .strict();
export type DuplicateAssessmentRequest = z.infer<typeof createDuplicateAssessmentSchema>;
export interface DuplicateAssessmentCandidateView {
  assetId: string;
  rootId: string;
  domain: string | null;
  relativePath: string;
  sizeBytes: number;
  ownerKinds: string[];
}
export interface DuplicateAssessmentEventView {
  id: string;
  generation: number;
  classification: DuplicateAssessmentClassification;
  reasonCode: DuplicateAssessmentReason;
  actorId: string;
  reviewedAt: string;
}
export interface DuplicateAssessmentView {
  id: string;
  assetIds: [string, string];
  generation: number;
  current: DuplicateAssessmentEventView;
  assessmentApplicability: "recorded_for_this_snapshot" | "evidence_changed" | "unavailable";
}
export interface DuplicatePairReviewView {
  assetIds: [string, string];
  candidates: [DuplicateAssessmentCandidateView, DuplicateAssessmentCandidateView];
  evidenceRevision: string;
  declaredConstraints: Array<"distinct_declared_variant">;
  assessment: DuplicateAssessmentView | null;
}
export interface DuplicateAssessmentCandidatesResponse {
  pairs: DuplicatePairReviewView[];
  truncated: boolean;
}
export interface DuplicateAssessmentListResponse {
  assessments: DuplicateAssessmentView[];
  nextCursor: string | null;
}
export interface DuplicateAssessmentHistoryResponse {
  assessment: DuplicateAssessmentView;
  events: DuplicateAssessmentEventView[];
  nextBeforeGeneration: number | null;
}
