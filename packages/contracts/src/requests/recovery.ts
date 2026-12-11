/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postRecoveryRehuntClearBodySchema = z.object({ resourceRef: z.string().min(1) });

export const postRecoveryRehuntBodySchema = z.object({
  resourceRef: z.string().min(1),
  representation: z.string().nullable().optional(),
});

export const postRecoveryStrikesBlockBodySchema = z.object({
  releaseTitle: z.string().min(1),
  indexerId: z.string().nullable().optional(),
  resourceRef: z.string().nullable().optional(),
  reason: z.string().min(1).max(500),
});

export const postRecoveryStrikesByFingerprintForgiveParamsSchema = z.object({
  fingerprint: z.string(),
});

export const postRecoveryQuarantineByIdResolveBodySchema = z.object({
  decision: z.enum(["released", "discarded"]),
  reason: z.string().min(1).max(500),
});

export const postRecoveryQuarantineByIdResolveParamsSchema = z.object({ id: z.string() });
