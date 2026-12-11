/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postRepresentationUnitsByDomainByUnitIdRetireBodySchema = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const putRepresentationUnitsByDomainByUnitIdHoldBodySchema = z
  .object({
    mode: z.enum(["protect", "postpone"]),
    until: z.string().datetime({ offset: true }).nullable().optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const getRepresentationUnitsByDomainQuerySchema = z.string().uuid().optional();

export const putRepresentationUnitsByDomainPolicyBodySchema = z
  .object({
    mode: z.enum(["keep", "managed"]),
    minimumAgeDays: z.number().int().min(1).max(36500),
    gracePeriodDays: z.number().int().min(0).max(36500).default(0),
    requireStoragePressure: z.boolean().default(false),
  })
  .strict();

export const requestSchema_bdd56948bd = z.string().uuid();
