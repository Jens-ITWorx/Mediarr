import {
  candidateIdSchema,
  createPlanSchema,
  createRemediationSchema,
  genericRemediationIdSchema,
  planIdSchema,
  recoverLockSchema,
  remediationIdSchema,
  postIntegrityDuplicateCopiesByCandidateIdRemediationsBodySchema,
  revisionSchema,
} from "@mediarr/contracts/requests/integrityDuplicatePlans";
import type { Db } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  adultEvidenceIds,
  freshPrivacyScope,
  adultNotFound,
  mentionsAdult,
  privacyScope,
  scopeList,
} from "../services/adultScope.js";
import { privateDuplicateEvidence } from "../services/integrityDuplicatePrivacy.js";
import { GenericDuplicateRemediationService } from "../services/genericDuplicateRemediation.js";
import { IntegrityDuplicatePlanService } from "../services/integrityDuplicatePlans.js";
import { IntegrityDuplicateRemediationService } from "../services/integrityDuplicateRemediation.js";
import type { Runtime } from "../services/runtime.js";

/**
 * Decoded-audio evidence remains review-only. Remediation is a separate, explicit escalation that
 * recomputes full-file SHA-256 and uses the crash-safe hardlink journal. Audio equivalence alone can
 * never authorize a byte effect.
 */
export function registerIntegrityDuplicatePlanRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  const prefix = "/integrity/audio-duplicates";
  const scoped = async (req: FastifyRequest, parentPlanId?: string) => {
    const actor = requireAdmin(req);
    const roots = () => runtime.workbench.roots();
    const guard = async (value: unknown) => {
      const user = await db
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
      if ((await freshPrivacyScope(req, db)).adult) return;
      if (await privateDuplicateEvidence(db, roots(), value)) throw adultNotFound();
    };
    const service = new IntegrityDuplicatePlanService(
      db,
      roots,
      !(await freshPrivacyScope(req, db)).adult,
      guard
    );
    const visibility = async (value: unknown) => {
      await guard(value);
      if (parentPlanId)
        await guard(await new IntegrityDuplicatePlanService(db, roots).get(parentPlanId));
      else await guard(req.body);
    };
    return {
      guard,
      service,
      remediation: new IntegrityDuplicateRemediationService(
        db,
        roots,
        runtime.effectBroker,
        runtime.ownership,
        service,
        visibility
      ),
    };
  };
  const genericFor = async (req: FastifyRequest) => {
    const { guard } = await scoped(req);
    return new GenericDuplicateRemediationService(
      db,
      () => runtime.workbench.roots(),
      runtime.effectBroker,
      runtime.ownership,
      guard
    );
  };

  // Duplicate copies under the adult root (or of adult files) stay private outside the adult scope:
  // they are omitted from the lists, and remediating them answers 404 (TODO 259).
  const hiddenAdult = async (req: Parameters<typeof privacyScope>[0], value: unknown) =>
    !(await privacyScope(req, db)).adult && mentionsAdult(value, await adultEvidenceIds(db));
  app.get("/integrity/duplicate-copies", { schema: { tags: ["integrity"] } }, async (req) => {
    const generic = await genericFor(req);
    requireAdmin(req);
    const result = await generic.candidates();
    return { ...result, candidates: await scopeList(req, db, result.candidates) };
  });
  app.post(
    "/integrity/duplicate-copies/:candidateId/remediations",
    {
      schema: {
        params: candidateIdSchema,
        body: postIntegrityDuplicateCopiesByCandidateIdRemediationsBodySchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      const generic = await genericFor(req);
      requireAdmin(req);
      const { candidateId } = req.params as z.infer<typeof candidateIdSchema>;
      const candidate = (await generic.candidates()).candidates.find((c) => c.id === candidateId);
      if (candidate && (await hiddenAdult(req, candidate))) throw adultNotFound();
      return generic.prepare(candidateId, req.id);
    }
  );
  app.get(
    "/integrity/duplicate-copy-remediations",
    { schema: { tags: ["integrity"] } },
    async (req) => {
      const generic = await genericFor(req);
      requireAdmin(req);
      const result = await generic.remediations();
      return { ...result, remediations: await scopeList(req, db, result.remediations) };
    }
  );
  app.post(
    "/integrity/duplicate-copy-remediations/:remediationId/execute",
    {
      schema: {
        params: genericRemediationIdSchema,
        body: revisionSchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      const generic = await genericFor(req);
      requireAdmin(req);
      const { remediationId } = req.params as z.infer<typeof genericRemediationIdSchema>;
      const { revision } = req.body as z.infer<typeof revisionSchema>;
      const existing = (await generic.remediations()).remediations.find(
        (r) => r.id === remediationId
      );
      if (existing && (await hiddenAdult(req, existing))) throw adultNotFound();
      return generic.execute(remediationId, revision);
    }
  );
  app.post(
    "/integrity/duplicate-copy-remediations/:remediationId/finalize",
    {
      schema: {
        params: genericRemediationIdSchema,
        body: revisionSchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      const generic = await genericFor(req);
      requireAdmin(req);
      const { remediationId } = req.params as z.infer<typeof genericRemediationIdSchema>;
      const { revision } = req.body as z.infer<typeof revisionSchema>;
      const existing = (await generic.remediations()).remediations.find(
        (r) => r.id === remediationId
      );
      if (existing && (await hiddenAdult(req, existing))) throw adultNotFound();
      return generic.finalize(remediationId, revision);
    }
  );
  app.post(
    "/integrity/duplicate-copy-remediations/recover-lock",
    { schema: { body: recoverLockSchema, tags: ["integrity"] } },
    async (req) => {
      const generic = await genericFor(req);
      requireAdmin(req);
      return generic.recoverLock((req.body as z.infer<typeof recoverLockSchema>).rootId);
    }
  );

  app.get(prefix, { schema: { tags: ["integrity"] } }, async (req) => {
    requireAdmin(req);
    return (await scoped(req)).service.list();
  });
  app.post(
    `${prefix}/plans`,
    { schema: { body: createPlanSchema, tags: ["integrity"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const body = req.body as z.infer<typeof createPlanSchema>;
      return (await scoped(req)).service.create({ ...body, actorId: actor.id });
    }
  );
  app.get(`${prefix}/plans`, { schema: { tags: ["integrity"] } }, async (req) => {
    requireAdmin(req);
    return (await scoped(req)).service.listPlans();
  });
  app.get(
    `${prefix}/plans/:id`,
    { schema: { params: planIdSchema, tags: ["integrity"] } },
    async (req) => {
      requireAdmin(req);
      return (await scoped(req)).service.get((req.params as z.infer<typeof planIdSchema>).id);
    }
  );
  app.post(
    `${prefix}/plans/:id/approve`,
    {
      schema: {
        params: planIdSchema,
        body: postIntegrityDuplicateCopiesByCandidateIdRemediationsBodySchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      return (await scoped(req)).service.approve(
        (req.params as z.infer<typeof planIdSchema>).id,
        actor.id
      );
    }
  );
  app.post(
    `${prefix}/plans/:id/revalidate`,
    {
      schema: {
        params: planIdSchema,
        body: postIntegrityDuplicateCopiesByCandidateIdRemediationsBodySchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return (await scoped(req)).service.revalidate(
        (req.params as z.infer<typeof planIdSchema>).id
      );
    }
  );

  app.get(
    `${prefix}/plans/:id/remediations`,
    { schema: { params: planIdSchema, tags: ["integrity"] } },
    async (req) => {
      requireAdmin(req);
      const id = (req.params as z.infer<typeof planIdSchema>).id;
      return (await scoped(req, id)).remediation.list(id);
    }
  );
  app.post(
    `${prefix}/plans/:id/remediations`,
    {
      schema: {
        params: planIdSchema,
        body: createRemediationSchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof planIdSchema>;
      const body = req.body as z.infer<typeof createRemediationSchema>;
      return (await scoped(req, id)).remediation.prepare({
        parentPlanId: id,
        duplicateAssetId: body.duplicateAssetId,
        correlationId: req.id,
      });
    }
  );
  app.post(
    `${prefix}/plans/:id/remediations/:remediationId/execute`,
    {
      schema: {
        params: remediationIdSchema,
        body: revisionSchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const params = req.params as z.infer<typeof remediationIdSchema>;
      const body = req.body as z.infer<typeof revisionSchema>;
      return (await scoped(req, params.id)).remediation.execute({
        parentPlanId: params.id,
        remediationId: params.remediationId,
        revision: body.revision,
      });
    }
  );
  app.post(
    `${prefix}/plans/:id/remediations/:remediationId/finalize`,
    {
      schema: {
        params: remediationIdSchema,
        body: revisionSchema,
        tags: ["integrity"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const params = req.params as z.infer<typeof remediationIdSchema>;
      const body = req.body as z.infer<typeof revisionSchema>;
      return (await scoped(req, params.id)).remediation.finalize({
        parentPlanId: params.id,
        remediationId: params.remediationId,
        revision: body.revision,
      });
    }
  );
  app.post(
    `${prefix}/recover-lock`,
    { schema: { body: recoverLockSchema, tags: ["integrity"] } },
    async (req) => {
      requireAdmin(req);
      // Recovery itself never touches media. The executor proves that the recorded local owner
      // process is dead before deleting a lock. The reviewed Observe exemption only permits lock
      // recovery; every later filesystem syscall still requires a fresh destructive capability.
      const body = req.body as z.infer<typeof recoverLockSchema>;
      return (await scoped(req)).remediation.recoverLock(body.rootId);
    }
  );
}
