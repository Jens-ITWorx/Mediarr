import { z } from "zod";
const language = z.string().regex(/^[a-z]{2}$/);
const schema = z.object({
  state: z.enum(["match", "mismatch", "unknown"]), claimedLanguage: language.nullable(),
  measuredLanguages: z.array(language).max(16), source: z.literal("import-release-claim").nullable(),
  reason: z.enum(["legacy-unbound", "source-changed", "ambiguous-claim", "untagged-audio", "multiple-languages", "different-language"]).nullable(),
  analyzedAt: z.iso.datetime().nullable(),
});
export function readAudioLanguageClaim(value: unknown) {
  const parsed = schema.safeParse(value); if (!parsed.success) return null;
  const claim = parsed.data;
  if (new Set(claim.measuredLanguages).size !== claim.measuredLanguages.length ||
      [...claim.measuredLanguages].sort().some((tag, index) => tag !== claim.measuredLanguages[index])) return null;
  if (claim.state === "unknown") return claim.reason !== null && claim.reason !== "different-language" ? claim : null;
  if (claim.source !== "import-release-claim" || claim.claimedLanguage === null || claim.measuredLanguages.length !== 1 || claim.analyzedAt === null) return null;
  const same = claim.claimedLanguage === claim.measuredLanguages[0];
  return claim.state === "match" ? same && claim.reason === null ? claim : null :
    !same && claim.reason === "different-language" ? claim : null;
}
const searchSchema = z.object({ resourceRef: z.string().max(64), title: z.string().trim().min(1).max(2000).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/) });
export function audioLanguageClaimSearchPath(value: unknown): string | null {
  const parsed = searchSchema.safeParse(value); if (!parsed.success) return null;
  const search = parsed.data, match = /^(movie|episode):(.+)$/.exec(search.resourceRef);
  if (!match || !z.uuid().safeParse(match[2]).success) return null;
  return `/explorer?resourceRef=${encodeURIComponent(search.resourceRef)}&title=${encodeURIComponent(search.title.slice(0, 300))}`;
}
