import { z } from "zod";

const id = z.string().uuid();
const offset = z.number().int().min(0).max(1_000_000);
const limit = z.number().int().min(1).max(25);

export const artistAlbumUpgradeStatusQuerySchema = z
  .object({
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    limit: z.coerce.number().int().min(1).max(25).default(25),
  })
  .strict();

/** Positive recorded-analysis evidence only. An empty list never proves the goal is met. */
export const artistAlbumUpgradeStatusSchema = z
  .object({
    artistId: id,
    albums: z
      .array(
        z
          .object({
            albumId: id,
            title: z.string(),
            upgrades: z.array(
              z
                .object({
                  representationId: id,
                  slotLabel: z.string().min(1),
                  belowGoalTracks: z.number().int().positive(),
                })
                .strict()
            ),
            lastSearch: z
              .object({
                at: z.string().datetime({ offset: true }),
                results: z.number().int().nonnegative(),
                outcome: z.enum(["completed", "cancelled", "failed"]),
              })
              .strict()
              .nullable(),
          })
          .strict()
      )
      .max(25),
    offset,
    limit,
    total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(
    (page) => {
      const representationIds = page.albums.flatMap((album) =>
        album.upgrades.map((upgrade) => upgrade.representationId)
      );
      return (
        new Set(page.albums.map((album) => album.albumId)).size === page.albums.length &&
        new Set(representationIds).size === representationIds.length &&
        page.albums.length === Math.min(page.limit, Math.max(0, page.total - page.offset))
      );
    },
    "Inconsistent album upgrade-status page"
  );

export type ArtistAlbumUpgradeStatus = z.infer<typeof artistAlbumUpgradeStatusSchema>;
export type MusicAlbumUpgradeEvidence = ArtistAlbumUpgradeStatus["albums"][number]["upgrades"][number];
