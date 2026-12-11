import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  createDuplicateAssessmentSchema,
  reviewDuplicateAssessmentSchema,
  duplicateAssessmentIdSchema,
  duplicateAssessmentListQuerySchema,
  duplicateAssessmentHistoryQuerySchema,
} from "@mediarr/contracts/requests/integrityDuplicateAssessments";
import type { Db } from "@mediarr/database";
import { requireAdmin } from "../plugins/auth.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { privateDuplicateEvidence } from "../services/integrityDuplicatePrivacy.js";
import { IntegrityDuplicateAssessmentService } from "../services/integrityDuplicateAssessments.js";
import type { Runtime } from "../services/runtime.js";

/** Explicit operational audit only; no domain/file policy reads these decisions. */
export function registerIntegrityDuplicateAssessmentRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  const prefix = "/integrity/duplicate-assessments";
  const service = (req: FastifyRequest) => {
    const actor = requireAdmin(req);
    const privateEvidence = (exec: Db, value: unknown) =>
      privateDuplicateEvidence(exec, runtime.workbench.roots(), value);
    return new IntegrityDuplicateAssessmentService(db, () => runtime.workbench.roots(), {
      authorize: async (exec) => {
        const user = await exec
          .selectFrom("users")
          .select(["role", "disabled_at"])
          .where("id", "=", actor.id)
          .executeTakeFirst();
        if (!user || user.role !== "admin" || user.disabled_at !== null)
          throw new AppError(
            ErrorCode.FORBIDDEN,
            applicationMessage("apiMessage.admin_access_required_812fc83710"),
            403
          );
      },
      adultAllowed: async (exec) => (await freshPrivacyScope(req, exec)).adult,
      visible: async (exec, value) =>
        (await freshPrivacyScope(req, exec)).adult || !(await privateEvidence(exec, value)),
      privateEvidence,
    });
  };
  app.get(`${prefix}/candidates`, { schema: { tags: ["integrity"] } }, (req) =>
    service(req).candidates()
  );
  app.get(
    prefix,
    { schema: { querystring: duplicateAssessmentListQuerySchema, tags: ["integrity"] } },
    (req) => {
      const query = duplicateAssessmentListQuerySchema.parse(req.query);
      return service(req).list(query.after, query.limit);
    }
  );
  app.post(
    prefix,
    { schema: { body: createDuplicateAssessmentSchema, tags: ["integrity"] } },
    (req) =>
      service(req).review(createDuplicateAssessmentSchema.parse(req.body), requireAdmin(req).id)
  );
  app.get(
    `${prefix}/:id/history`,
    {
      schema: {
        params: duplicateAssessmentIdSchema,
        querystring: duplicateAssessmentHistoryQuerySchema,
        tags: ["integrity"],
      },
    },
    (req) => {
      const { id } = duplicateAssessmentIdSchema.parse(req.params);
      const query = duplicateAssessmentHistoryQuerySchema.parse(req.query);
      return service(req).history(id, query.beforeGeneration, query.limit);
    }
  );
  app.post(
    `${prefix}/:id/review`,
    {
      schema: {
        params: duplicateAssessmentIdSchema,
        body: reviewDuplicateAssessmentSchema,
        tags: ["integrity"],
      },
    },
    (req) =>
      service(req).review(
        reviewDuplicateAssessmentSchema.parse(req.body),
        requireAdmin(req).id,
        duplicateAssessmentIdSchema.parse(req.params).id
      )
  );
}
