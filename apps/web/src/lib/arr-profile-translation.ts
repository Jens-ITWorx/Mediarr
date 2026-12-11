import type { MessageKey } from "../i18n/messages.js";
import { z } from "zod";

const text = z.string().max(2000), quality = z.string().min(1).max(256), id = z.number().int().safe();
const nativePolicySchema = z.object({ semantics: z.literal("native-reviewed"), donorParity: z.literal(false), ranking: z.literal("native-default"), defaultOrder: z.array(quality).min(1).max(128), unrepresentedNativeQualities: z.array(quality).max(128), sourceLeaves: z.array(z.object({ id, name: text, nativeQuality: quality.nullable(), allowed: z.boolean(), groupId: id.nullable() })).max(512), sourceGroups: z.array(z.object({ id, allowed: z.boolean().nullable(), qualityIds: z.array(id).max(512) })).max(512), notes: z.array(text).max(512) });
export type NativeQualityPolicy = z.infer<typeof nativePolicySchema>;
export function readNativeQualityPolicy(value: unknown): NativeQualityPolicy | null {
  const parsed = nativePolicySchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data;
}

/**
 * ST118: how an imported *arr quality profile was translated, line by line, from the plan's own
 * payload — what carried over as is and what did not transfer one to one. Nothing is inferred
 * beyond what the plan states.
 */
export interface ProfileTranslationPayload {
  allowed?: string[] | undefined;
  qualityGroups?: string[][] | null | undefined;
  cutoff?: string | null | undefined;
  upgradesAllowed?: boolean | undefined;
  minFormatScore?: number | undefined;
  cutoffFormatScore?: number | null | undefined;
  formatScores?: Record<string, number> | undefined;
  sizeNotes?: string[] | undefined;
  translation?:
    | {
        aliased?: { from: string; to: string }[] | undefined;
        zeroScoresIgnored?: number | undefined;
        donorOrderRetained?: boolean | undefined;
        cutoffFallback?: boolean | undefined;
        qualityPolicy?: NativeQualityPolicy | undefined;
      }
    | undefined;
}

export interface TranslationLine {
  kind: "kept" | "changed";
  key: MessageKey;
  params?: Record<string, string | number>;
}

export function profileTranslationLines(payload: ProfileTranslationPayload | undefined): TranslationLine[] {
  if (!payload) return [];
  const lines: TranslationLine[] = [];
  const allowed = payload.allowed ?? [];
  if (allowed.length > 0) lines.push({ kind: "kept", key: "st118.allowed", params: { count: allowed.length } });
  const groups = (payload.qualityGroups ?? []).filter((group) => group.length > 1);
  if (groups.length > 0)
    lines.push({ kind: "kept", key: "st118.groups", params: { count: groups.length, groups: groups.map((group) => group.join(" = ")).join("; ") } });
  if (payload.cutoff) lines.push({ kind: "kept", key: "st118.cutoff", params: { cutoff: payload.cutoff } });
  if (payload.upgradesAllowed !== undefined)
    lines.push({ kind: "kept", key: payload.upgradesAllowed ? "st118.upgradesOn" : "st118.upgradesOff" });
  const scores = Object.keys(payload.formatScores ?? {}).length;
  if (scores > 0 || payload.minFormatScore !== undefined)
    lines.push({
      kind: "kept",
      key: "st118.scores",
      params: { count: scores, min: payload.minFormatScore ?? 0, cutoff: payload.cutoffFormatScore ?? "—" },
    });
  for (const alias of payload.translation?.aliased ?? [])
    lines.push({ kind: "changed", key: "st118.aliased", params: { from: alias.from, to: alias.to } });
  if (payload.translation?.zeroScoresIgnored)
    lines.push({ kind: "changed", key: "st118.zeroScores", params: { count: payload.translation.zeroScoresIgnored } });
  if (payload.translation && payload.translation.donorOrderRetained === false)
    lines.push({ kind: "changed", key: "st118.order" });
  if (payload.translation?.cutoffFallback) lines.push({ kind: "changed", key: "st118.cutoffFallback" });
  if ((payload.sizeNotes ?? []).length > 0) lines.push({ kind: "changed", key: "st118.sizes", params: { count: payload.sizeNotes!.length } });
  return lines;
}
