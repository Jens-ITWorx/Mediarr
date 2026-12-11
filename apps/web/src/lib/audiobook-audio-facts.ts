import { z } from "zod";
const count = z.number().int().nonnegative().safe();
const factsSchema = z.object({ status: z.enum(["complete", "partial", "unknown"]), codecs: z.array(z.string().regex(/^[a-z0-9_]{1,64}$/)).max(3200), channels: z.array(z.number().int().min(1).max(256)).max(256), bitrateKbps: z.object({ min: z.number().positive().max(10_000_000), max: z.number().positive().max(10_000_000) }).nullable(), measuredParts: count, totalParts: count, belowFloorParts: count, warning: z.literal("below_configured_floor").nullable(), minimumBitrateKbps: z.number().int().min(0).max(1024) });
const policySchema = z.object({ minimumBitrateKbps: z.number().int().min(0).max(1024), revision: z.string().regex(/^[a-f0-9]{64}$/) });
export function readAudiobookAudioFacts(value: unknown) {
  const parsed = factsSchema.safeParse(value); if (!parsed.success) return null;
  const row = parsed.data;
  if (row.measuredParts > row.totalParts || row.belowFloorParts > row.measuredParts || row.bitrateKbps && row.bitrateKbps.min > row.bitrateKbps.max || new Set(row.codecs).size !== row.codecs.length || new Set(row.channels).size !== row.channels.length) return null;
  if ((row.warning !== null) !== (row.minimumBitrateKbps > 0 && row.belowFloorParts > 0)) return null;
  if (row.status === "unknown" && (row.measuredParts !== 0 || row.codecs.length || row.channels.length || row.bitrateKbps !== null || row.belowFloorParts !== 0)) return null;
  if (row.status !== "unknown" && (!row.measuredParts || !row.codecs.length)) return null;
  if (row.status === "complete" && (row.measuredParts !== row.totalParts || !row.channels.length || !row.bitrateKbps)) return null;
  return row;
}
export function readAudiobookAudioPolicy(value: unknown) { const parsed = policySchema.safeParse(value); return parsed.success ? parsed.data : null; }
export function audiobookAudioPolicyPayload(value: string, revision: string) {
  if (!/^\d+$/.test(value.trim()) || !/^[a-f0-9]{64}$/.test(revision)) return null;
  const minimumBitrateKbps = Number(value);
  return Number.isInteger(minimumBitrateKbps) && minimumBitrateKbps >= 0 && minimumBitrateKbps <= 1024 ? { minimumBitrateKbps, expectedRevision: revision } : null;
}
