/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const putLibraryMovieByIdRepresentationsBySlotMonitorBodySchema = z.object({
  monitored: z.boolean(),
});

export const postLibraryMovieByIdRepresentationsBySlotSearchParamsSchema = z.object({
  id: z.string(),
  slot: z.string(),
});

export const getLibraryMovieByIdRepresentationsParamsSchema = z.object({ id: z.string() });
