import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_178f86ca78,
  getExclusionsQuerySchema,
  requestSchema_3793e6b9a0,
  requestSchema_79580872d2,
  requestSchema_7a8a29c7d0,
  requestSchema_a6b1324440,
  requestSchema_bcc48e0c9a,
  postExclusionsByIdClearParamsSchema,
} from "@mediarr/contracts/requests/exclusions";
import type { Db } from "@mediarr/database";
import {
  ACQUISITION_EXCLUSION_SCOPES,
  AcquisitionExclusionRepository,
  type AcquisitionExclusionScope,
} from "@mediarr/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
const scopeType = z.enum(ACQUISITION_EXCLUSION_SCOPES);
const bodySchema = z
  .object({
    scopeType,
    domain: requestSchema_79580872d2,
    resourceRef: requestSchema_178f86ca78,
    representationSlot: requestSchema_a6b1324440,
    title: requestSchema_7a8a29c7d0,
    reason: requestSchema_3793e6b9a0,
    detail: requestSchema_bcc48e0c9a,
  })
  .strict();

/** Global/domain/item/representation acquisition fences with audit-friendly soft undo. */
export function registerExclusionRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const exclusions = new AcquisitionExclusionRepository(db);

  app.get(
    "/exclusions",
    {
      schema: {
        querystring: getExclusionsQuerySchema,
        tags: ["exclusions"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const query = req.query as {
        domain?: string;
        includeCleared: boolean;
        limit: number;
      };
      return {
        exclusions: await exclusions.list({
          ...(query.domain ? { domain: query.domain } : {}),
          includeCleared: query.includeCleared,
          limit: query.limit,
        }),
      };
    }
  );

  app.post(
    "/exclusions",
    { schema: { body: bodySchema, tags: ["exclusions"] } },
    async (req, reply) => {
      const user = requireAdmin(req);
      const body = req.body as z.infer<typeof bodySchema>;
      try {
        const exclusion = await exclusions.record({
          scopeType: body.scopeType as AcquisitionExclusionScope,
          domain: body.domain ?? null,
          resourceRef: body.resourceRef ?? null,
          representationSlot: body.representationSlot ?? null,
          title: body.title,
          reason: body.reason,
          detail: body.detail ?? null,
          createdBy: user.id,
        });
        await runtime.events.append("acquisition.exclusion.created", {
          correlationId: req.id,
          ...(exclusion.resourceRef ? { resourceRef: exclusion.resourceRef } : {}),
          payload: {
            id: exclusion.id,
            scope: exclusion.scopeType,
            domain: exclusion.domain,
            representationSlot: exclusion.representationSlot,
            title: exclusion.title,
            reason: exclusion.reason,
            createdBy: user.id,
          },
        });
        reply.code(201);
        return { exclusion };
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          error instanceof Error ? error.message : "invalid acquisition exclusion",
          400
        );
      }
    }
  );

  const clear = async (req: FastifyRequest) => {
    const user = requireAdmin(req);
    const { id } = req.params as { id: string };
    const cleared = await exclusions.clear(id, user.id);
    if (!cleared)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.active_acquisition_exclusion_not_found_2f96210705"),
        404
      );
    await runtime.events.append("acquisition.exclusion.cleared", {
      correlationId: req.id,
      resourceRef: `exclusion:${id}`,
      payload: { id, clearedBy: user.id },
    });
    return { id, cleared: true as const };
  };

  app.post(
    "/exclusions/:id/clear",
    { schema: { params: postExclusionsByIdClearParamsSchema, tags: ["exclusions"] } },
    clear
  );
  app.delete(
    "/exclusions/:id",
    { schema: { params: postExclusionsByIdClearParamsSchema, tags: ["exclusions"] } },
    clear
  );
}
