import { z } from "zod";
import {
  comicIssueCreatorsSchema,
  comicCreatorLibrarySchema,
  comicCreatorRoleSchema,
  type ComicCreatorRole,
} from "@mediarr/contracts/requests/comic-issue-creators";

export type { ComicCreatorRole };
export type ComicCreatorDetail = z.infer<typeof comicIssueCreatorsSchema>;
export type ComicCreatorLibrary = z.infer<typeof comicCreatorLibrarySchema>;
const labelKey = z.string().regex(/^[a-f0-9]{64}$/);

/** The label is a recorded literal, never a split name or a canonical person identity. */
export function creatorFilter(key: string, role?: string) {
  const parsedKey = labelKey.safeParse(key);
  const parsedRole = role ? comicCreatorRoleSchema.safeParse(role) : null;
  return parsedKey.success && (!parsedRole || parsedRole.success)
    ? { labelKey: parsedKey.data, role: parsedRole?.data ?? null }
    : null;
}

export function readComicCreators(input: unknown, issueId: string): ComicCreatorDetail | null {
  const parsed = comicIssueCreatorsSchema.safeParse(input);
  if (!parsed.success || parsed.data.issueId !== issueId) return null;
  const result = parsed.data;
  if ((result.state === "known") !== result.credits.length > 0) return null;
  if (new Set(result.sources.map((source) => source.kind)).size !== result.sources.length)
    return null;
  for (const credit of result.credits) {
    if (new Set(credit.sources.map((source) => source.kind)).size !== credit.sources.length)
      return null;
    if (
      credit.sources.some(
        (source) =>
          !result.sources.some((state) => state.kind === source.kind && state.state === "known") ||
          (source.kind === "comicinfo" &&
            (source.fileAssetId !== result.fileAssetId || result.fileAssetId === null))
      )
    )
      return null;
  }
  return result;
}

export function readComicCreatorLibrary(
  input: unknown,
  key: string,
  role: ComicCreatorRole | null
): ComicCreatorLibrary | null {
  const parsed = comicCreatorLibrarySchema.safeParse(input);
  if (!parsed.success || parsed.data.labelKey !== key || parsed.data.role !== role) return null;
  const result = parsed.data;
  if (result.items.length > 0 && result.label === null) return null;
  if (new Set(result.items.map((row) => row.issueId)).size !== result.items.length) return null;
  if (
    result.items.some(
      (row) =>
        !row.credits.some(
          (credit) =>
            credit.labelKey === key &&
            credit.label === result.label &&
            (role === null || credit.role === role)
        )
    )
  )
    return null;
  return result;
}
