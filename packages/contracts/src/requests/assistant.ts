/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postAssistantAskBodySchema = z
  .object({
    question: z.string().trim().min(3).max(2000),
    resourceRef: z
      .string()
      .regex(/^[a-z-]+:[0-9a-f-]{36}$/)
      .optional(),
  })
  .strict();

export const putAssistantSettingsBodySchema = z
  .object({ enabled: z.boolean(), apiKey: z.string().max(400).optional() })
  .strict();
