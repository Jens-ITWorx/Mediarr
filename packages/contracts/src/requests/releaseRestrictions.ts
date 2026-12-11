/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const version = z.number().int().min(1).max(2_147_483_646);

export const params = z.strictObject({ id: z.uuid() });

export const requestSchema_8a17663d70 = z.strictObject({
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
});

export const requestSchema_ff2454205b = z.strictObject({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
