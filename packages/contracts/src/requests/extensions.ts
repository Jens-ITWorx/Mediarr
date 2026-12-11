/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getExtensionsAcquisitionSourcesQuerySchema = z
  .object({ resourceRef: z.string().min(3).max(300).optional() })
  .strict();

export const putExtensionsByIdEnabledBodySchema = z.object({ enabled: z.boolean() }).strict();

export const getExtensionsByIdHealthParamsSchema = z
  .object({ id: z.string().regex(/^[a-z][a-z0-9.-]{0,127}$/) })
  .strict();
