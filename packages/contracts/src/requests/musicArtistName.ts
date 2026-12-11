/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_ec29ef3386 = z.object({ id: z.string().uuid() }).strict();
