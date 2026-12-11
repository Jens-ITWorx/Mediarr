/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postAuthOidcLinkBodySchema = z.object({ password: z.string().min(1).max(4096) });

export const getAuthOidcCallbackQuerySchema = z.object({
  state: z.string().min(1).max(256).optional(),
  code: z.string().min(1).max(8192).optional(),
  error: z.string().max(128).optional(),
});
