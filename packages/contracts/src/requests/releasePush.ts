/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const candidateSchema = z.object({
  // Optional at the wire boundary so HMAC signs exactly what the sender sent; default only after auth.
  source: z.string().max(120).optional(),
  title: z.string().min(1).max(1024),
  downloadUrl: z.string().url().max(4096).nullable().optional(),
  magnetUrl: z.string().max(8192).nullable().optional(),
  infohash: z.string().max(64).nullable().optional(),
  guid: z.string().max(1024).nullable().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  indexer: z.string().max(120).nullable().optional(),
});

export const getReleasePushEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
