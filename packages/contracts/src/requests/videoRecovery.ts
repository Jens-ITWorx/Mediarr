/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postRecoveryVideoReconstructApplyBodySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const getRecoveryVideoTargetsQuerySchema = z
  .object({
    domain: z.enum(["movie", "series"]),
    q: z.string().trim().max(160).optional(),
  })
  .strict();

export const getRecoveryVideoScanQuerySchema = z
  .object({
    rootId: z.string().min(1).max(160),
    cursor: z.string().max(16_384).optional(),
    limit: z.coerce.number().int().min(1).max(250).default(100),
  })
  .strict();

export const requestSchema_2ff70e5ac5 = z
  .object({
    rootId: z.string().min(1).max(160),
    candidates: z
      .array(
        z
          .object({
            relativePath: z.string().min(1).max(4096),
            candidateId: z.string().min(20).max(128),
          })
          .strict()
      )
      .min(2)
      .max(20),
    representationProfileId: z.string().uuid(),
    slotKey: z.string().min(1).max(160),
  })
  .strict()
  .superRefine((body, ctx) => {
    const keys = body.candidates.map(
      (candidate) => candidate.relativePath + "\u0000" + candidate.candidateId
    );
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({
        code: "custom",
        message: "Series pack candidates must be unique",
        path: ["candidates"],
      });
    }
  });

export const requestSchema_68ef4cdb74 = z
  .object({
    rootId: z.string().min(1).max(160),
    relativePath: z.string().min(1).max(4096),
    candidateId: z.string().min(20).max(128),
    representationProfileId: z.string().uuid(),
    slotKey: z.string().min(1).max(160),
  })
  .strict();

export const requestSchema_d5ac4c0486 = z.array(z.string().uuid()).min(1).max(20).optional();

export const requestSchema_8a7fc9e7c0 = z.string().uuid().optional();

export const requestSchema_c2273e6837 = z.string().min(20).max(128);

export const requestSchema_b6f3828bc2 = z.string().min(1).max(4096);

export const requestSchema_6d75ec6b07 = z.string().min(1).max(160);
