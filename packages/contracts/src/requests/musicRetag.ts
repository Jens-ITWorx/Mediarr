/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_34828ac332 = z.object({ albumId: z.string().uuid() }).strict();
