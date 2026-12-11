import { z } from "zod";

export const LIBRARY_TAG_LIMIT = 1000;
export const LIBRARY_TAG_LABEL_LIMIT = 100;
export const libraryTagsParamsSchema = z
  .object({
    domain: z.enum(["movie", "series"]),
    id: z.string().uuid(),
  })
  .strict();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const libraryTagsSaveSchema = z
  .object({
    expectedRevision: revision,
    tagIds: z
      .array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER))
      .max(LIBRARY_TAG_LIMIT),
  })
  .strict();
export const libraryTagCreateSchema = z
  .object({
    expectedRevision: revision,
    label: z.string().trim().min(1).max(LIBRARY_TAG_LABEL_LIMIT),
  })
  .strict();

export interface LibraryTagsSnapshot {
  domain: "movie" | "series";
  identityId: string;
  selectedTagIds: number[];
  revision: string;
  catalog: { id: number; label: string }[];
  catalogTruncated: false;
}

export interface LibraryTagCatalog {
  catalog: { id: number; label: string }[];
  revision: string;
  catalogTruncated: false;
}

export interface LibraryTagCreated extends LibraryTagsSnapshot {
  createdTagId: number;
}
