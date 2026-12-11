import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  putRepresentationUnitsByDomainByUnitIdHoldBodySchema,
  putRepresentationUnitsByDomainPolicyBodySchema,
  getRepresentationUnitsByDomainQuerySchema,
  requestSchema_bdd56948bd,
  postRepresentationUnitsByDomainByUnitIdRetireBodySchema,
} from "@mediarr/contracts/requests/representationUnits";
import type { Db } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { isAdultRootId, privacyScope } from "../services/adultScope.js";
import {
  clearRetentionUnitHold,
  setRetentionUnitHold,
} from "../services/representationRetentionControl.js";
import {
  DOMAIN_POLICY_UNITS,
  evaluateRetentionUnit,
  loadRetentionUnit,
  readDomainRetentionPolicy,
  RETENTION_UNIT_DOMAINS,
  RETENTION_UNIT_PAGE_MAX,
  retentionUnitUnder,
  retentionUnitViews,
  retireRetentionUnit,
  writeDomainRetentionPolicy,
  type DomainPolicyUnit,
  type RetentionUnitDomain,
} from "../services/representationUnitRetention.js";
import type { Runtime } from "../services/runtime.js";

/**
 * Ledger #42 — multi-file representation lifecycle for music renditions, audiobook editions and
 * ebook format sets. Every route is administrator-only; every write re-checks the runtime mutation
 * gate (Observe/deny-all refuses) and retirement goes through the domain's own reviewed deletion.
 */
const domainParam = z.enum(RETENTION_UNIT_DOMAINS);
const unitParams = z.object({ domain: domainParam, unitId: requestSchema_bdd56948bd }).strict();
const runtimeDenied = "Retention changes are disabled in the current runtime mode";

export function registerRepresentationUnitRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  /** Roots whose units this caller may not see: the adult root outside the privacy scope. */
  const hiddenRoots = async (req: FastifyRequest): Promise<string[]> =>
    (await privacyScope(req, db)).adult
      ? []
      : runtime.workbench
          .roots()
          .filter((root) => isAdultRootId(root.id))
          .map((root) => root.path);
  /** A unit under a hidden root answers exactly like a unit that does not exist. */
  const visibleUnit = async (req: FastifyRequest, domain: RetentionUnitDomain, unitId: string) => {
    const unit = await loadRetentionUnit(db, runtime, domain, unitId);
    if (unit && retentionUnitUnder(unit, await hiddenRoots(req)))
      return { hidden: true, unit: null };
    return { hidden: false, unit };
  };
  const authorizeWrite = async (domain: RetentionUnitDomain) => {
    if (!(await runtime.authorizeDatabaseMutation(db, `${domain}.retention.hold`)))
      throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  };

  app.get(
    "/representation-units/:domain/policy",
    {
      schema: {
        params: z.object({ domain: z.enum(DOMAIN_POLICY_UNITS) }).strict(),
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { domain } = req.params as { domain: DomainPolicyUnit };
      return { domain, retention: await readDomainRetentionPolicy(db, domain) };
    }
  );

  app.put(
    "/representation-units/:domain/policy",
    {
      schema: {
        params: z.object({ domain: z.enum(DOMAIN_POLICY_UNITS) }).strict(),
        body: putRepresentationUnitsByDomainPolicyBodySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { domain } = req.params as { domain: DomainPolicyUnit };
      await authorizeWrite(domain);
      const body = req.body as {
        mode: "keep" | "managed";
        minimumAgeDays: number;
        gracePeriodDays: number;
        requireStoragePressure: boolean;
      };
      return { domain, retention: await writeDomainRetentionPolicy(db, domain, body) };
    }
  );

  /** Read-only lifecycle state of every present unit (optionally of one album/edition/Work). */
  app.get(
    "/representation-units/:domain",
    {
      schema: {
        params: z.object({ domain: domainParam }).strict(),
        querystring: z
          .object({
            parentId: getRepresentationUnitsByDomainQuerySchema,
            cursor: getRepresentationUnitsByDomainQuerySchema,
            limit: z.coerce.number().int().min(1).max(RETENTION_UNIT_PAGE_MAX).optional(),
          })
          .strict(),
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { domain } = req.params as { domain: RetentionUnitDomain };
      const { parentId, cursor, limit } = req.query as {
        parentId?: string;
        cursor?: string;
        limit?: number;
      };
      // library-wide listings are bounded pages; a parent view lists that one item's units
      const page = await retentionUnitViews(db, runtime, domain, {
        ...(parentId ? { parentId } : {}),
        ...(cursor ? { cursor } : {}),
        ...(limit ? { limit } : {}),
        hiddenRoots: await hiddenRoots(req),
      });
      return { domain, generatedAt: new Date().toISOString(), ...page };
    }
  );

  /** Protect indefinitely or postpone one unit as a whole. */
  app.put(
    "/representation-units/:domain/:unitId/hold",
    {
      schema: {
        params: unitParams,
        body: putRepresentationUnitsByDomainByUnitIdHoldBodySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { domain, unitId } = req.params as { domain: RetentionUnitDomain; unitId: string };
      const body = req.body as {
        mode: "protect" | "postpone";
        until?: string | null;
        reason?: string | null;
      };
      await authorizeWrite(domain);
      const { hidden, unit } = await visibleUnit(req, domain, unitId);
      if (hidden)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.not_found_e3ebaa16dd"),
          404
        );
      if (!unit || unit.retention?.mode !== "managed")
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.this_representation_is_not_currently_bb7c0c3a65"),
          409
        );
      try {
        const hold = await setRetentionUnitHold(db, domain, unitId, {
          mode: body.mode,
          until: body.until ?? null,
          reason: body.reason ?? null,
          createdBy: actor.id,
        });
        return { hold, unit: await evaluateRetentionUnit(db, unit) };
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          error instanceof Error ? error.message : "invalid retention hold",
          400
        );
      }
    }
  );

  /** Clearing a hold is non-destructive; a later retirement still rebuilds all evidence. */
  app.delete(
    "/representation-units/:domain/:unitId/hold",
    { schema: { params: unitParams, tags: ["representations"] } },
    async (req) => {
      requireAdmin(req);
      const { domain, unitId } = req.params as { domain: RetentionUnitDomain; unitId: string };
      await authorizeWrite(domain);
      if ((await visibleUnit(req, domain, unitId)).hidden)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.not_found_e3ebaa16dd"),
          404
        );
      return { cleared: await clearRetentionUnitHold(db, domain, unitId) };
    }
  );

  /** Retire exactly one reviewed unit through the domain's reviewed deletion journal. */
  app.post(
    "/representation-units/:domain/:unitId/retire",
    {
      schema: {
        params: unitParams,
        body: postRepresentationUnitsByDomainByUnitIdRetireBodySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { domain, unitId } = req.params as { domain: RetentionUnitDomain; unitId: string };
      const { expectedRevision } = req.body as { expectedRevision: string };
      if ((await visibleUnit(req, domain, unitId)).hidden)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.not_found_e3ebaa16dd"),
          404
        );
      const result = await retireRetentionUnit(
        db,
        runtime,
        { domain, unitId, expectedRevision, createdBy: actor.id },
        req.id
      );
      // paths stay server-side
      return result;
    }
  );
}
