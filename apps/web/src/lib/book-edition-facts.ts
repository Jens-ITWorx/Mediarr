import { z } from "zod";
import { BOOK_FORMATS } from "./book-format-policy.js";

const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const factsSchema = z.object({
  publisher: text(4096).nullable(),
  publishDate: text(100).nullable(),
  year: z.number().int().min(1).max(9999).nullable(),
  pageCount: z.number().int().positive().max(1_000_000).nullable(),
  coverUrl: z.string().max(4096).nullable(),
  originalTitle: text(500).nullable(),
  translators: z.array(text(200)).min(1).max(32).nullable(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  sourceProvider: z.enum(["openlibrary"]).nullable(),
  creditsSourceProvider: z.enum(["openlibrary", "manual"]).nullable().optional(),
  fetchedAt: z.iso.datetime().nullable(),
});

/** Edition-specific server evidence only; never fill gaps with work or inspected-file metadata. */
export function readBookEditionFacts(value: unknown, editionId?: string) {
  const result = factsSchema.safeParse(value);
  if (!result.success) return null;
  const facts = result.data;
  if (facts.coverUrl !== null) {
    const match = /^\/api\/v1\/books\/editions\/([a-f0-9-]{36})\/cover\?v=([a-f0-9]{64})$/i.exec(facts.coverUrl);
    if (!match || match[2] !== facts.revision || (editionId !== undefined && match[1] !== editionId)) return null;
  }
  return facts;
}

export function bookTranslationCreditsPayload(originalTitle: string, translatorLines: string, expectedRevision: string) {
  const translators = translatorLines.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
  if (!/^[a-f0-9]{64}$/.test(expectedRevision) || originalTitle.trim().length > 500 || /[\u0000-\u001f\u007f-\u009f]/.test(originalTitle.trim()) ||
      translators.length > 32 || translators.some(name => name.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) || new Set(translators).size !== translators.length) return null;
  return { originalTitle: originalTitle.trim() || null, translators: translators.length ? translators : null, expectedRevision };
}

export function readBookEditionFileMatches(value: unknown): readonly string[] {
  return Array.isArray(value) && value.length <= BOOK_FORMATS.length &&
    value.every(format => typeof format === "string" && BOOK_FORMATS.some(known => known === format)) &&
    new Set(value).size === value.length ? value : [];
}
