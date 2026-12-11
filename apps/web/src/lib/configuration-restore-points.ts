import { z } from "zod";
const uuid = z.uuid(), hash = z.string().regex(/^[a-f0-9]{64}$/), count = z.number().int().nonnegative().safe();
const text = z.string().max(4096);
const value = z.discriminatedUnion("state", [z.object({ state: z.literal("missing") }), z.object({ state: z.literal("redacted"), present: z.boolean() }), z.object({ state: z.literal("value"), value: z.union([z.string().max(512), z.number().finite(), z.null()]), truncated: z.boolean() })]);
const change = z.object({ table: z.enum(["quality_profiles", "custom_formats", "delay_profiles", "app_settings", "indexers", "download_clients", "language_profiles", "compat_tags", "release_restrictions", "representation_profiles"]), key: text.nullable(), action: z.enum(["remove-created", "recreate", "context", "restore-fields"]), fields: z.array(z.string().min(1).max(512)).max(32), values: z.array(z.object({ field: z.string().min(1).max(512), current: value, target: value })).max(32) });
const review = z.object({ totalChanges: count, shownChanges: count.max(100), totalFields: count, shownFields: count.max(3200), truncated: z.boolean(), budget: z.object({ maxChanges: z.literal(100), maxFieldsPerChange: z.literal(32), maxValueCharacters: z.literal(512), maxBytes: z.literal(65536) }) });
const preview = z.object({ id: uuid, revision: hash, operation: text, scope: z.literal("configuration-only"), restorable: z.boolean(), reason: z.enum(["configuration-context-only", "configuration-changed", "dependency-changed", "created-row-reference-proof-unavailable"]).nullable(), includesConnections: z.boolean(), changes: z.array(change).max(100), review });
const list = z.object({ points: z.array(z.object({ id: uuid, version: count, operation: text.nullable(), createdAt: z.iso.datetime({ offset: true }), includesConnections: z.boolean() })).max(32), scope: z.literal("configuration-only"), exclusions: z.array(z.string().max(128)).max(32) });
export type ConfigurationRestoreList = z.infer<typeof list>;
export type ConfigurationRestorePreview = z.infer<typeof preview>;
export type ConfigurationReviewValue = z.infer<typeof value>;
export function readConfigurationRestoreList(input: unknown) {
  const parsed = list.safeParse(input); if (!parsed.success) return null;
  return new Set(parsed.data.points.map(point => point.id)).size === parsed.data.points.length ? parsed.data : null;
}
export function readConfigurationRestorePreview(input: unknown, id: string) {
  const parsed = preview.safeParse(input); if (!parsed.success) return null;
  const p = parsed.data, r = p.review;
  if (p.id !== id || p.restorable !== (p.reason === null) || r.shownChanges !== p.changes.length || r.totalChanges < r.shownChanges || r.totalFields < r.shownFields || r.shownFields !== p.changes.reduce((sum, c) => sum + c.values.length, 0) || !r.truncated && (r.totalChanges !== r.shownChanges || r.totalFields !== r.shownFields)) return null;
  for (const c of p.changes) {
    if (new Set(c.fields).size !== c.fields.length || c.fields.length !== c.values.length || c.values.some((v, i) => v.field !== c.fields[i])) return null;
    if ((c.table === "indexers" || c.table === "download_clients") && (c.key !== null || c.values.some(v => ["password", "api_key", "username", "proxy", "settings", "url_base"].includes(v.field) && (v.current.state === "value" || v.target.state === "value")))) return null;
  }
  return p;
}
const restored = z.object({ ok: z.literal(true), undoPointId: uuid.nullable(), scope: z.literal("configuration-only") });
export type ConfigurationRestoreResult = z.infer<typeof restored>;
export function isConfigurationRestoreResult(input: unknown): input is ConfigurationRestoreResult { return restored.safeParse(input).success; }
