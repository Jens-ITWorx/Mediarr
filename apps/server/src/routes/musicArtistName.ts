import { requestSchema_ec29ef3386 } from "@mediarr/contracts/requests/musicArtistName";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import {
  artistNameChangeSchema,
  editMusicArtistName,
  readMusicArtistName,
} from "../services/musicArtistName.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicArtistNameRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const params = requestSchema_ec29ef3386;
  app.get("/music/artists/:id/name", { schema: { params, tags: ["music"] } }, (req) =>
    readMusicArtistName(db, runtime, (req.params as { id: string }).id, req.sessionUser!.id)
  );
  app.put(
    "/music/artists/:id/name",
    { schema: { params, body: artistNameChangeSchema, tags: ["music"] } },
    (req) => {
      requireAdmin(req);
      return editMusicArtistName(db, runtime, {
        artistId: (req.params as { id: string }).id,
        actorUserId: req.sessionUser!.id,
        correlationId: req.id,
        change: req.body,
      });
    }
  );
}
