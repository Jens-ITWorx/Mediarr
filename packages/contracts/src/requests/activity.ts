/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getActivityByIdParamsSchema = z.object({ id: z.string().min(1) });
