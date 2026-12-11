/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const fileAssignmentListQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(1_000_000).optional(),
    pageSize: z.coerce.number().int().min(1).max(200).optional(),
    sort: z.enum(["path", "size-desc", "size-asc"]).optional(),
    reviewMode: z.literal("selection").optional(),
  })
  .strict();

export const fileAssignmentDetailQuery = z
  .object({ reviewMode: z.literal("selection").optional() })
  .strict();

export const fileAssignmentReviewBody = z
  .object({
    targetIds: z
      .array(z.string().min(1))
      .max(500)
      .refine((ids) => new Set(ids).size === ids.length, "Target ids must be unique"),
  })
  .strict();
