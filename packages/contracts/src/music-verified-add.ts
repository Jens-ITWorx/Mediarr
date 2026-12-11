import { z } from "zod";

const mbid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const verifiedMusicAddSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().uuid(),
    artistName: z
      .string()
      .min(1)
      .max(1000)
      .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value)),
    status: z.enum(["queued", "verifying", "failed", "cancelled", "applied"]),
    currentJobId: z.string().uuid().nullable(),
    verified: z.number().int().min(0).max(500),
    total: z.number().int().min(0).max(500),
    error: z.string().max(2048).nullable(),
    result: z
      .object({
        artistId: z.string().uuid(),
        created: z.boolean(),
        albums: z
          .array(
            z
              .object({
                albumId: z.string().uuid(),
                mbid,
                status: z.enum(["added", "exists"]),
              })
              .strict()
          )
          .max(500),
        trackJobs: z.number().int().min(0).max(500),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.verified <= value.total &&
      (value.status === "applied") === (value.result !== null) &&
      (value.status !== "applied" ||
        (value.verified === value.total && value.result!.albums.length === value.total)) &&
      (!value.result ||
        new Set(value.result.albums.map((album) => album.mbid)).size ===
          value.result.albums.length),
    "Invalid Music Add receipt"
  );
export type VerifiedMusicAdd = z.infer<typeof verifiedMusicAddSchema>;
