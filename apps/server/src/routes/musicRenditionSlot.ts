import { musicRenditionSlotReplaceSchema } from "@mediarr/contracts";
import {
  requestSchema_49449c28fe,
  requestSchema_efbdc44556,
} from "@mediarr/contracts/requests/musicRenditionSlot";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  replaceMusicRenditionSlotFiles,
  reviewMusicRenditionSlot,
} from "../services/musicRenditionSlot.js";
import type { Runtime } from "../services/runtime.js";

/** Ledger #279: per rendition slot track files, quality verdicts and reviewed replacement. */
export function registerMusicRenditionSlotRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const params = requestSchema_efbdc44556;
  const base = "/music/albums/:albumId/representations/:representationId/slot";
  app.get(
    base,
    { schema: { params, querystring: requestSchema_49449c28fe, tags: ["music"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      return reviewMusicRenditionSlot(db, runtime, {
        albumId,
        representationId,
        actorUserId: actor.id,
      });
    }
  );
  app.post(
    `${base}/replace`,
    { schema: { params, body: musicRenditionSlotReplaceSchema, tags: ["music"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      return replaceMusicRenditionSlotFiles(db, runtime, {
        albumId,
        representationId,
        actorUserId: actor.id,
        body: req.body,
        correlationId: req.id,
      });
    }
  );
}
