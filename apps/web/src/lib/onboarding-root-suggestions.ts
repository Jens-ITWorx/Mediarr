import { z } from "zod";
const reasonSchema = z.enum(["root-limit", "suggestion-limit", "entry-limit", "directory-limit", "depth-limit", "time-limit", "unavailable", "no-registered-roots"]);
const rowSchema = z.object({ id: z.string().min(1).max(1024), rootId: z.string().min(1).max(256), relativePath: z.string().max(8192), path: z.string().min(1).max(8192), suggestedDomain: z.enum(["movie", "series", "music", "book", "audiobook", "comic", "podcast", "periodical", "creator", "rom", "adult"]).nullable(), fileCount: z.number().int().nonnegative().safe().nullable(), countComplete: z.boolean(), evidence: z.enum(["configured-root", "folder-name", "file-types", "mixed-or-unknown", "unavailable"]), filesystem: z.object({ status: z.enum(["observed", "unsupported-platform", "unavailable"]), type: z.string().max(256).nullable(), pooled: z.boolean().nullable() }), writable: z.boolean() });
const schema = z.object({ suggestions: z.array(rowSchema).max(32), incomplete: z.boolean(), reasons: z.array(reasonSchema).max(8), limits: z.object({ roots: z.literal(24), suggestions: z.literal(32), entries: z.literal(5000), directories: z.literal(512), depth: z.literal(4) }) });
export type OnboardingRootSuggestions = z.infer<typeof schema>;
export function readOnboardingRootSuggestions(value: unknown): OnboardingRootSuggestions | null {
  const parsed = schema.safeParse(value);
  if (!parsed.success || new Set(parsed.data.suggestions.map(row => row.id)).size !== parsed.data.suggestions.length || parsed.data.suggestions.some(row => row.fileCount === null && row.countComplete || row.evidence === "unavailable" && row.fileCount !== null)) return null;
  return parsed.data;
}
