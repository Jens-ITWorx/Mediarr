import {
  executeBodySchema,
  planBodySchema,
  planIdSchema,
  requestSchema_1f35e3f61c,
  requestSchema_ef300c0ff0,
} from "@mediarr/contracts/requests/integrityRepairs";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { privacyScope } from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";

/**
 * Generic Library Integrity repair plans (master TODO 340). Administrator-only. Dry-run is read-only
 * and plan creation persists only the reviewed plan record (both stay available in Observe); execute
 * is deny-all gated centrally and re-authorized by the executor and before every step. Adult-scope
 * findings and plans answer 404 outside the adult privacy scope.
 */
export function registerIntegrityRepairRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  const prefix = "/integrity/repairs";
  const executor = runtime.integrityRepairs;

  app.get(`${prefix}/classes`, { schema: { tags: ["integrity"] } }, async (req) => {
    requireAdmin(req);
    return { classes: executor.classes() };
  });

  app.get(
    `${prefix}/findings`,
    {
      schema: {
        querystring: requestSchema_1f35e3f61c,
        tags: ["integrity"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { findingClass } = req.query as { findingClass: string };
      return { findings: await executor.findings(findingClass, await privacyScope(req, db)) };
    }
  );

  app.post(
    `${prefix}/dry-run`,
    { schema: { body: planBodySchema, tags: ["integrity"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const body = req.body as z.infer<typeof planBodySchema>;
      return executor.dryRun(body.findingClass, body.target, actor.id, await privacyScope(req, db));
    }
  );

  app.post(
    `${prefix}/plans`,
    { schema: { body: planBodySchema, tags: ["integrity"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const body = req.body as z.infer<typeof planBodySchema>;
      const created = await executor.createPlan(
        body.findingClass,
        body.target,
        actor.id,
        await privacyScope(req, db),
        req.id
      );
      reply.code(201);
      return created;
    }
  );

  app.get(
    `${prefix}/plans`,
    {
      schema: {
        querystring: requestSchema_ef300c0ff0,
        tags: ["integrity"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { limit } = req.query as { limit: number };
      return { plans: await executor.listPlans(await privacyScope(req, db), limit) };
    }
  );

  app.get(
    `${prefix}/plans/:id`,
    { schema: { params: planIdSchema, tags: ["integrity"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return executor.getPlan(id, await privacyScope(req, db));
    }
  );

  app.post(
    `${prefix}/plans/:id/execute`,
    { schema: { params: planIdSchema, body: executeBodySchema, tags: ["integrity"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const { token } = req.body as z.infer<typeof executeBodySchema>;
      const result = await executor.execute(
        id,
        token ?? null,
        actor.id,
        await privacyScope(req, db),
        req.id
      );
      reply.code(202);
      return result;
    }
  );
}
