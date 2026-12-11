import { z } from "zod";
const schema = z.object({ status: z.enum(["verified", "unknown"]), format: z.enum(["epub", "pdf"]).nullable(), pageCount: z.number().int().positive().max(10_000_000).nullable(), pageCountSource: z.enum(["pdf-page-tree", "epub-page-list", "epub-ncx-page-list"]).nullable(), drm: z.object({ status: z.enum(["detected", "clear", "unknown"]), evidence: z.enum(["pdf-password-required", "pdf-encryption-filter", "pdf-no-encryption-filter", "epub-resource-encryption", "epub-no-resource-encryption", "epub-font-obfuscation-only"]).nullable() }), checkedAt: z.string().datetime().nullable(), reason: z.string().regex(/^[a-z0-9-]{1,100}$/).nullable() });
export type BookDocumentFacts = z.infer<typeof schema>;
/** Only the explicit safe per-file projection is used; absent/null evidence never falls back to raw DB size. */
export const bookDocumentSize = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
export function readBookDocumentFacts(value: unknown, expectedFormat: string): BookDocumentFacts | null {
  const parsed = schema.safeParse(value); if (!parsed.success) return null;
  const facts = parsed.data;
  if (facts.status === "unknown") return facts.pageCount === null && facts.pageCountSource === null && facts.drm.status === "unknown" && facts.drm.evidence === null && facts.checkedAt === null ? facts : null;
  if (!facts.format || facts.format !== expectedFormat.trim().toLowerCase() || !facts.checkedAt || (facts.pageCount === null) !== (facts.pageCountSource === null)) return null;
  if (facts.pageCountSource && (facts.format === "pdf") !== (facts.pageCountSource === "pdf-page-tree")) return null;
  const evidence = facts.drm.evidence;
  if (facts.drm.status === "clear" && !(facts.format === "pdf" ? evidence === "pdf-no-encryption-filter" : evidence === "epub-no-resource-encryption" || evidence === "epub-font-obfuscation-only")) return null;
  if (facts.drm.status === "detected" && !(facts.format === "pdf" ? evidence === "pdf-password-required" || evidence === "pdf-encryption-filter" : evidence === "epub-resource-encryption")) return null;
  if (facts.drm.status === "unknown" && evidence !== null) return null;
  return facts;
}
