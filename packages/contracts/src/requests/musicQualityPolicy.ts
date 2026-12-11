/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_7d501ca4bb = z.object({ albumId: z.string().uuid() });

export const requestSchema_d0bee25691 = z.object({ artistId: z.string().uuid() });
