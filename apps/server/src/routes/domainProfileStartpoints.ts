import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { readDomainProfileStartpoints } from "../services/domainProfileStartpoints.js";
export function registerDomainProfileStartpointRoutes(app: FastifyInstance, db: Db) {
  const query = z.object({ rootAfter: z.uuid().optional() }).strict();
  app.get(
    "/profile-startpoints",
    { schema: { querystring: query, tags: ["studio"] } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const before = await currentAdminReadScope(req, db),
        value = await readDomainProfileStartpoints(db, query.parse(req.query).rootAfter);
      if ((await currentAdminReadScope(req, db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current profile configuration scope changed", 403);
      return value;
    }
  );
}
