/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postSystemBackupsByNameVerifyParamsSchema = z.object({
  name: z.string().regex(/^backup-[\w-]+$/),
});

export const requestSchema_d416aae869 = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9._/-]+\.mbak$/)
  .refine(
    (key) => !key.split("/").some((part) => part === "." || part === ".." || part === ""),
    "invalid object key"
  );
