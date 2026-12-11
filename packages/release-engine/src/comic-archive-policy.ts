import {
  comicArchivePolicySchema,
  type ComicArchivePolicy,
} from "@mediarr/contracts/requests/comic-archive-policy";
import { AppError, ErrorCode } from "@mediarr/contracts";
export class ComicArchivePolicyError extends AppError {
  constructor() {
    super(
      ErrorCode.CONFLICT,
      "Comic archive policy or its assignment changed; review the current profile",
      409
    );
  }
}
export { comicArchivePolicySchema, type ComicArchivePolicy };
/** Release words are claims only. The import must independently inspect the physical archive header. */
export function comicArchiveClaim(
  raw: unknown,
  title: string
): { status: "matches" | "mismatch" | "unknown"; formats: string[] } {
  const parsed = comicArchivePolicySchema.safeParse(raw);
  if (!parsed.success || title.length > 8192) return { status: "unknown", formats: [] };
  const formats = [
    ...new Set(
      [...title.toLowerCase().matchAll(/(?:^|[^a-z0-9])(cbz|cbr|pdf|epub)(?=$|[^a-z0-9])/g)].map(
        (match) => match[1]!
      )
    ),
  ];
  return {
    status: !formats.length
      ? "unknown"
      : formats.every((format) => new Set<string>(parsed.data.allowedFormats).has(format))
        ? "matches"
        : "mismatch",
    formats,
  };
}
