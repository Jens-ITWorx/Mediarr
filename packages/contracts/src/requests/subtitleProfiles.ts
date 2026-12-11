/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const language = z
  .string()
  .trim()
  .min(2)
  .max(8)
  .regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,4})?$/)
  .transform((value) => value.toLowerCase());

export const requirement = z
  .object({
    language,
    forced: z.enum(["no", "also", "only"]).default("no"),
    hearingImpaired: z.enum(["no", "also", "only"]).default("no"),
    cutoffScore: z.number().finite().min(0).max(1000).default(70),
    minScore: z.number().finite().min(0).max(1000).default(0),
  })
  .strict()
  .refine(
    (value) => value.minScore <= value.cutoffScore,
    "Minimum score cannot exceed cutoff score"
  );

export const equivalences = z
  .record(z.string(), z.array(language).max(64))
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    if (Object.keys(value).length > 64)
      ctx.addIssue({ code: "custom", message: "At most 64 language equivalences are allowed" });
    for (const key of Object.keys(value)) {
      const parsed = language.safeParse(key);
      if (!parsed.success || seen.has(parsed.data))
        ctx.addIssue({
          code: "custom",
          message: "Invalid or duplicate equivalence language",
          path: [key],
        });
      if (parsed.success) seen.add(parsed.data);
    }
  })
  .transform((value) =>
    Object.fromEntries(
      Object.entries(value).map(([key, values]) => [key.trim().toLowerCase(), values])
    )
  );

export const fields = {
  name: z.string().trim().min(1).max(80),
  requirements: z.array(requirement).min(1).max(64),
  audioExclusions: z.array(language).max(64).default([]),
  equivalences: equivalences.default({}),
};

export const profile = z
  .object(fields)
  .strict()
  .superRefine((value, ctx) => {
    if (Object.keys(value.equivalences).length > 64)
      ctx.addIssue({ code: "custom", message: "At most 64 language equivalences are allowed" });
    const keys = value.requirements.map(
      (item) => `${item.language}:${item.forced}:${item.hearingImpaired}`
    );
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({ code: "custom", message: "Duplicate subtitle requirements" });
  });

export const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const params = z.object({ id: z.string().uuid() });

export const postSubtitlesProfilesByIdCloneBodySchema = z
  .object({ name: fields.name, expectedRevision: revisionSchema })
  .strict();
