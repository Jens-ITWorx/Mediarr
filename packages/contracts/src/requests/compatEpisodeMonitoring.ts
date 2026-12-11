import { z } from "zod";

export const compatEpisodeMonitorBodySchema = z
  .object({
    episodeIds: z.array(z.number().int().positive().safe()).max(1000),
    monitored: z.boolean(),
  })
  .strict();
