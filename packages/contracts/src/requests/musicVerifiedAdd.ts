/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_16577c0e16 = z.object({}).strict().nullish();

export const requestSchema_49449c28fe = z.object({}).strict();

export const requestSchema_ec29ef3386 = z.object({ id: z.string().uuid() }).strict();
