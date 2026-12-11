/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const planIdSchema = z.object({ id: z.string().uuid() });

export const remediationIdSchema = z.object({
  id: z.string().uuid(),
  remediationId: z.string().uuid(),
});

export const createPlanSchema = z.object({
  clusterId: z.string().regex(/^exact-audio:[a-f0-9]{8}$/i),
  canonicalAssetId: z.string().uuid(),
});

export const createRemediationSchema = z.object({ duplicateAssetId: z.string().uuid() }).strict();

export const revisionSchema = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export const recoverLockSchema = z.object({ rootId: z.string().min(1).max(160) }).strict();

export const candidateIdSchema = z.object({ candidateId: z.string().regex(/^[a-f0-9]{64}$/) });

export const genericRemediationIdSchema = z.object({ remediationId: z.string().uuid() });

export const postIntegrityDuplicateCopiesByCandidateIdRemediationsBodySchema = z
  .object({})
  .strict();
