import { z } from "zod";
const schema = z.object({ enabled: z.boolean(), region: z.string().regex(/^[A-Z]{2}$/), revision: z.string().regex(/^[a-f0-9]{64}$/), notificationsEnabled: z.boolean() });
export type DigitalReleaseSettings = z.infer<typeof schema>;
export type DigitalReleaseDraft = { enabled: boolean; region: string; revision: string };
export function readDigitalReleaseSettings(input: unknown) { const parsed = schema.safeParse(input); return parsed.success ? parsed.data : null; }
export function digitalReleasePayload(draft: DigitalReleaseDraft) { const parsed = schema.pick({ enabled: true, region: true, revision: true }).safeParse(draft); return parsed.success ? { enabled: parsed.data.enabled, region: parsed.data.region, expectedRevision: parsed.data.revision } : null; }
