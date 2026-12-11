import { z } from "zod";
export const comicArchivePolicySchema = z
  .object({
    version: z.literal(1),
    allowedFormats: z
      .array(z.enum(["cbz", "cbr"]))
      .min(1)
      .max(2)
      .refine((values) => new Set(values).size === values.length),
  })
  .strict();
export type ComicArchivePolicy = z.infer<typeof comicArchivePolicySchema>;
