import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import {
  assignComicArchiveProfile,
  readComicArchiveProfile,
} from "../services/comicArchiveProfiles.js";
import type { Runtime } from "../services/runtime.js";
export function registerComicArchiveProfileRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
) {
  const params = z.object({ id: z.uuid() }).strict(),
    query = z.object({ after: z.uuid().optional() }).strict(),
    body = z
      .object({
        profileId: z.uuid().nullable(),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict();
  app.get(
    "/comics/series/:id/archive-profile",
    { schema: { params, querystring: query, tags: ["comics"] } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const before = await currentAdminReadScope(req, db),
        result = await readComicArchiveProfile(
          db,
          params.parse(req.params).id,
          query.parse(req.query).after
        );
      if ((await currentAdminReadScope(req, db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current comic configuration scope changed", 403);
      return result;
    }
  );
  app.put(
    "/comics/series/:id/archive-profile",
    { schema: { params, body, tags: ["comics"] } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const before = await currentAdminReadScope(req, db);
      const result = await assignComicArchiveProfile(
        db,
        params.parse(req.params).id,
        body.parse(req.body),
        currentAdminDatabaseWrite(req, runtime, "comics.archive-profile.assign")
      );
      if ((await currentAdminReadScope(req, db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current comic configuration scope changed", 403);
      return result;
    }
  );
}
