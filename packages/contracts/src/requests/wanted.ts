/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_7eba37493a = z.string().max(100).optional();

export const requestSchema_859ac76604 = z.string().trim().max(200).optional();

export const requestSchema_54b3db798a = z.enum(["missing", "cutoff"]).default("missing");

/** Non-secret recorded import provenance, retained independently of current linked-account policy. */
export const wantedSourceSchema = z.object({ kind: z.literal("trakt-watchlist"), sourceId: z.uuid() }).strict();
export type WantedSource = z.infer<typeof wantedSourceSchema>;
