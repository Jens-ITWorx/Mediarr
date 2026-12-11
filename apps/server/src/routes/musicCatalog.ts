import {
  postMusicArtistsByIdSourceLinkBodySchema,
  requestSchema_28b5b12598,
  postMusicArtistsByIdSourceLinkBodySchema_9006,
  requestSchema_c550773219,
  getMusicArtistsByIdCatalogQuerySchema,
} from "@mediarr/contracts/requests/musicCatalog";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import { createMusicArtistLinkService } from "../services/musicArtistLink.js";
import type { Runtime } from "../services/runtime.js";
import { searchArtworkUrl } from "./artwork.js";

export function registerMusicCatalogRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const params = requestSchema_28b5b12598;
  const mbid = requestSchema_c550773219;
  const links = createMusicArtistLinkService(db, (id) =>
    runtime.metadataGovernor.schedule("musicbrainz", "foreground", () =>
      runtime.musicBrainz.lookupArtist(id)
    )
  );
  app.get(
    "/music/artists/:id/source-match",
    { schema: { params, querystring: z.object({ mbid }), tags: ["music"] } },
    async (req) =>
      links.preview((req.params as { id: string }).id, (req.query as { mbid: string }).mbid)
  );
  app.post(
    "/music/artists/:id/source-link",
    {
      schema: {
        params,
        body: z.object({
          mbid,
          fingerprint: postMusicArtistsByIdSourceLinkBodySchema,
          confirm: postMusicArtistsByIdSourceLinkBodySchema_9006,
        }),
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const body = req.body as { mbid: string; fingerprint: string };
      return links.apply((req.params as { id: string }).id, body.mbid, body.fingerprint, actor.id);
    }
  );
  app.get(
    "/music/artists/:id/catalog/status",
    { schema: { params, tags: ["music"] } },
    async (req) => runtime.musicCatalog.status((req.params as { id: string }).id)
  );
  app.get(
    "/music/artists/:id/catalog",
    {
      schema: {
        params,
        tags: ["music"],
        querystring: getMusicArtistsByIdCatalogQuerySchema,
      },
    },
    async (req) => {
      const result = await runtime.musicCatalog.list(
        (req.params as { id: string }).id,
        req.query as { offset: number; limit: number }
      );
      return {
        ...result,
        entries: result.entries.map((entry) => ({
          ...entry,
          coverUrl: searchArtworkUrl(
            db,
            `https://coverartarchive.org/release-group/${entry.mbid}/front-250`
          ),
        })),
      };
    }
  );
  app.post(
    "/music/artists/:id/catalog/refresh",
    {
      preHandler: [
        async (req) => {
          authorizeAction(req, "JOB_CONTROL");
        },
      ],
      schema: { params, tags: ["music"] },
    },
    async (req, reply) => {
      const result = await runtime.musicCatalog.start((req.params as { id: string }).id);
      return reply.code(202).send(result);
    }
  );
}
