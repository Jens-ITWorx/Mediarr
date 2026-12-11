/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getMetadataByIdFieldsByFieldParamsSchema = z.object({
  id: z.string(),
  field: z.string(),
});

export const putMetadataByIdFieldsByFieldBodySchema = z.object({ value: z.unknown() });

export const putMetadataProvidersByKeyCredentialsParamsSchema = z.object({ key: z.string() });

export const putMetadataArtworkCredentialsByKeyBodySchema = z
  .object({
    secrets: z
      .object({
        TMDB_API_KEY: z.string().max(4096).optional(),
        TVDB_API_KEY: z.string().max(4096).optional(),
        TVDB_PIN: z.string().max(4096).optional(),
        COMICVINE_API_KEY: z.string().max(4096).optional(),
      })
      .strict(),
  })
  .strict();

export const putMetadataArtworkCredentialsByKeyParamsSchema = z
  .object({ key: z.enum(["tmdb", "tvdb", "comicvine"]) })
  .strict();

export const putMetadataProvidersByKeyCredentialsBodySchema = z.object({
  secrets: z.record(z.string(), z.string()),
});

export const putMetadataAnimeMappingsBodySchema = z
  .object({
    enabled: z.boolean(),
    source: z.string().url().startsWith("https://").max(500).optional(),
  })
  .strict();

export const deleteLibraryByDomainByIdMetadataLocksByFieldParamsSchema = z.enum([
  "title",
  "year",
  "firstReleaseDate",
]);

export const putLibraryByDomainByIdMetadataBodySchema_5e11 = z
  .number()
  .int()
  .min(1)
  .max(9999)
  .nullable()
  .optional();

export const putLibraryByDomainByIdMetadataBodySchema = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .optional();

export const requestSchema_11576f04af = z.string().regex(/^[a-f0-9]{64}$/);

export const requestSchema_6e433fa56a = z
  .object({ domain: z.enum(["movie", "series", "book", "album"]), id: z.string().uuid() })
  .strict();
