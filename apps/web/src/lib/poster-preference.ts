import { z } from "zod";
const schema = z.object({ preferDutch: z.boolean(), revision: z.string().regex(/^[a-f0-9]{64}$/), source: z.literal("global-poster-policy"), language: z.literal("nl"), fallback: z.literal("existing-artwork"), manualSelectionFirst: z.literal(true) });
export function readPosterPreference(value: unknown) { const parsed = schema.safeParse(value); return parsed.success ? parsed.data : null; }
