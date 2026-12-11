import { verifiedMusicAddSchema } from "@mediarr/contracts";
import {
  requestSchema_16577c0e16,
  requestSchema_49449c28fe,
  requestSchema_ec29ef3386,
} from "@mediarr/contracts/requests/musicVerifiedAdd";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  cancelVerifiedMusicAdd,
  listVerifiedMusicAdds,
  readVerifiedMusicAdd,
  registerVerifiedMusicAdd,
  resumeVerifiedMusicAdd,
  verifiedMusicAddInputSchema,
} from "../services/musicVerifiedAdd.js";
import type { Runtime } from "../services/runtime.js";

export function registerVerifiedMusicAddRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const params = requestSchema_ec29ef3386;
  const querystring = requestSchema_49449c28fe;
  app.post(
    "/music/artists/from-musicbrainz/verified",
    {
      schema: {
        body: verifiedMusicAddInputSchema,
        response: { 202: verifiedMusicAddSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const result = await registerVerifiedMusicAdd(
        db,
        runtime,
        req.body as z.infer<typeof verifiedMusicAddInputSchema>,
        actor.id,
        req.id
      );
      return reply.code(202).send(result);
    }
  );
  app.get("/music/add-requests", { schema: { querystring, tags: ["music"] } }, (req) => {
    const actor = requireAdmin(req);
    return listVerifiedMusicAdds(db, actor.id);
  });
  app.get(
    "/music/add-requests/:id",
    { schema: { params, querystring, response: { 200: verifiedMusicAddSchema }, tags: ["music"] } },
    (req) => {
      const actor = requireAdmin(req);
      return readVerifiedMusicAdd(db, actor.id, (req.params as z.infer<typeof params>).id);
    }
  );
  for (const action of ["cancel", "resume"] as const) {
    app.post(
      `/music/add-requests/:id/${action}`,
      {
        schema: {
          params,
          querystring,
          body: requestSchema_16577c0e16,
          response: { 200: verifiedMusicAddSchema },
          tags: ["music"],
        },
      },
      (req) => {
        const actor = requireAdmin(req);
        const id = (req.params as z.infer<typeof params>).id;
        return action === "cancel"
          ? cancelVerifiedMusicAdd(db, runtime, actor.id, id, req.id)
          : resumeVerifiedMusicAdd(db, runtime, actor.id, id, req.id);
      }
    );
  }
}
