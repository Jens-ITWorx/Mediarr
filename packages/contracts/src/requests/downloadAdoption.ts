/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const resourceRef = z
  .string()
  .max(300)
  .regex(/^(?:(?:movie|episode):[^:]+|season:[^:]+:\d{1,4}|seasons:[^:]+:\d{1,4}-\d{1,4})$/);

export const input = z.object({
  observationId: z.string().min(1).max(500),
  clientId: z.string().min(1).max(200),
  externalId: z.string().min(1).max(300),
  resourceRef,
  representationSlotId: z.string().uuid().optional(),
  slotKey: z.string().min(1).max(100).optional(),
});

export const batchParams = z.object({ id: z.string().uuid() });

export const itemParams = z.object({ id: z.string().uuid(), itemId: z.string().uuid() });

export const resolveBody = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("select"),
    resourceRef,
    representationSlotId: z.string().uuid().nullable().optional(),
    slotKey: z.string().min(1).max(100),
  }),
  z.object({ action: z.literal("dismiss") }),
]);

export const postDownloadClientsAdoptionAdoptionsByGrabIdReleaseParamsSchema = z.object({
  grabId: z.string().uuid(),
});

export const postDownloadClientsAdoptionBatchesByIdApplyBodySchema = z
  .object({ itemIds: z.array(z.string().uuid()).min(1).max(100).optional() })
  .strict();

export const postDownloadClientsAdoptionApplyBodySchema = z.object({ reportId: z.string().uuid() });

/** OP047: map one observed queue row to its adoption handoff key (read-only, bounded). */
export const getDownloadClientsAdoptionHandoffQuerySchema = z.object({
  observationId: z.string().min(1).max(200),
});
export const getDownloadClientsAdoptionChoicesQuerySchema = z.object({
  q: z.string().max(100).default(""),
  observationKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export const getDownloadClientsAdoptionReadinessQuerySchema = z.object({}).strict();
