import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { SeriesRepository } from "@mediarr/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

/**
 * FS075 — which episodes a season pack in interactive search would bring, next to what the library
 * already holds. Read-only: the series' own episode list and present file mappings for the series
 * behind a `season:` or `episode:` search target. The browser combines this with the release
 * title's parsed seasons/episodes; nothing here guesses a pack's real contents.
 */
const querySchema = z.object({ resourceRef: z.string().min(1).max(200) });

export interface PackCoverageEpisode {
  episodeNumber: number;
  monitored: boolean;
  hasFile: boolean;
  airDate: string | null;
}

export interface PackCoverageResponse {
  seriesId: string;
  seriesTitle: string;
  seasons: { seasonNumber: number; episodes: PackCoverageEpisode[] }[];
}

async function seriesIdFor(db: Db, resourceRef: string): Promise<string | null> {
  const [kind, id] = resourceRef.split(":");
  if (!id) return null;
  if (kind === "season" || kind === "series") return id;
  if (kind !== "episode") return null;
  const row = await db
    .selectFrom("episodes")
    .select("series_identity_id")
    .where("identity_id", "=", id)
    .executeTakeFirst();
  return row?.series_identity_id ?? null;
}

export async function readPackCoverage(
  db: Db,
  resourceRef: string
): Promise<PackCoverageResponse | null> {
  const seriesId = await seriesIdFor(db, resourceRef);
  if (!seriesId) return null;
  const aggregate = await new SeriesRepository(db).get(seriesId);
  if (!aggregate) return null;
  return {
    seriesId,
    seriesTitle: aggregate.title,
    seasons: aggregate.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      episodes: season.episodes.map((episode) => ({
        episodeNumber: episode.episodeNumber,
        monitored: episode.monitored,
        // a file whose path vanished (missing_since) is not something you still have
        hasFile: episode.files.some((file) => file.missing_since == null),
        airDate: episode.airDate,
      })),
    })),
  };
}

export function registerPackCoverageRoutes(app: FastifyInstance, db: Db): void {
  app.get(
    "/series/pack-coverage",
    { schema: { querystring: querySchema, tags: ["library"] } },
    async (req) => {
      const { resourceRef } = req.query as z.infer<typeof querySchema>;
      const coverage = await readPackCoverage(db, resourceRef);
      if (!coverage)
        throw new AppError(ErrorCode.NOT_FOUND, "No series belongs to this search target", 404);
      return coverage;
    }
  );
}
