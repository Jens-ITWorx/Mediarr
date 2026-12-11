/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postSeriesByIdSearchRequestsByRequestIdRetryBodySchema = z.object({
  expectedUpdatedAt: z.string().datetime(),
});

export const postSeriesByIdSearchRequestsByRequestIdRetryParamsSchema = z.string().uuid();

export const postSeriesByIdSearchRequestsBodySchema = z.object({ requestId: z.string().uuid() });

export const requestSchema_28b5b12598 = z.object({ id: z.string().uuid() });
