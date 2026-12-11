/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const bodySchema = z
  .object({
    app: z.enum(["radarr", "sonarr"]),
    url: z.string().url(),
    apiKey: z.string().min(1),
    limit: z.number().int().min(1).max(10).default(5),
  })
  .strict();
