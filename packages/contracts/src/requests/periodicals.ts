/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postPeriodicalsByIdIssuesByIssueIdMonitorBodySchema = z
  .object({ monitored: z.boolean() })
  .strict();

export const requestSchema_05cd5a9eb8 = z.string().min(1);

export const postPeriodicalsByIdBackfillBodySchema = z
  .object({ newest: z.number().int().min(1).max(1000).optional() })
  .strict();

export const postPeriodicalsBodySchema_0585 = z
  .number()
  .int()
  .min(1)
  .max(10_000)
  .nullable()
  .optional();

export const putPeriodicalsByIdBodySchema = z.boolean().optional();

export const getPeriodicalsByIdQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const requestSchema_f10ffde321 = z.object({ id: z.string().min(1) });

export const postPeriodicalsBodySchema_4d0d = z.number().int().min(1).max(1000).optional();

export const postPeriodicalsBodySchema_c238 = z.enum(["none", "newest", "all"]).default("none");

export const postPeriodicalsBodySchema_e4a2 = z.boolean().default(true);

export const postPeriodicalsBodySchema = z.string().url();

export const postPeriodicalsPreviewBodySchema = z.object({ feedUrl: z.string().url() }).strict();
