import {
  descriptorSchema,
  requestSchema_3dfd6b308d,
  requestSchema_3ee73d12a5,
  putPolicyByScopeTypeByScopeIdBodySchema,
  putPolicyByScopeTypeByScopeIdParamsSchema,
  getPolicyTemplatesQuerySchema,
  postPolicyTemplatesBodySchema,
  postPolicyBulkBodySchema,
  requestSchema_e3337a3039,
  postPolicyEffectiveBodySchema,
} from "@mediarr/contracts/requests/policy";
import type { Db, PolicyScopeType } from "@mediarr/database";
import {
  PolicyRepository,
  type PolicyCondition,
  type PolicyDescriptor,
  type PolicyDocument,
  type PolicyScopeNode,
} from "@mediarr/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";

/**
 * Hierarchical policy API (M27). The caller passes the scope chain for an item; the resolver returns
 * the effective policy with per-field provenance, conflicts and the policy version — the data behind
 * the Effective Policy Inspector. Set / reset-to-inherited / simulate / templates / bulk are exposed.
 */
const SCOPE_TYPES = [
  "global",
  "domain",
  "library",
  "source",
  "tag",
  "entity",
  "edition",
  "representation",
] as const;
const nodeSchema = z.object({ scopeType: z.enum(SCOPE_TYPES), scopeId: requestSchema_e3337a3039 });

const simulationOverrideSchema = z.object({
  node: nodeSchema,
  fields: postPolicyBulkBodySchema,
  conditions: requestSchema_3ee73d12a5,
  priority: requestSchema_3dfd6b308d,
});

type SimulationOverride = {
  node: PolicyScopeNode;
  fields: PolicyDocument;
  conditions?: PolicyCondition[];
  priority?: number;
};

export interface PolicyExplanationContext {
  representationId: string | null;
  representationSlotKey: string | null;
  representationKind: "movie" | "episode" | null;
}

/**
 * Resolve the opaque representation scope id to the durable realised slot when it is one. Policy
 * scopes are deliberately generic, so a caller may also use a non-realised id; that stays valid and
 * simply produces a null slot key instead of making an otherwise valid policy inspection fail.
 */
async function explanationContextFor(
  db: Db,
  descriptor: PolicyDescriptor
): Promise<PolicyExplanationContext> {
  const representationId = descriptor.representationId ?? null;
  if (!representationId) {
    return { representationId: null, representationSlotKey: null, representationKind: null };
  }

  const movie = await db
    .selectFrom("movie_representations")
    .select(["slot_key"])
    .where("id", "=", representationId)
    .executeTakeFirst();
  if (movie) {
    return {
      representationId,
      representationSlotKey: movie.slot_key,
      representationKind: "movie",
    };
  }

  const episode = await db
    .selectFrom("episode_representations")
    .select(["slot_key"])
    .where("id", "=", representationId)
    .executeTakeFirst();
  if (episode) {
    return {
      representationId,
      representationSlotKey: episode.slot_key,
      representationKind: "episode",
    };
  }

  return { representationId, representationSlotKey: null, representationKind: null };
}

export function registerPolicyRoutes(app: FastifyInstance, db: Db): void {
  const repo = new PolicyRepository(db);

  /** Effective Policy Inspector: resolve a scope chain (+ optional entity context for conditionals). */
  app.post(
    "/policy/effective",
    {
      schema: {
        body: z.object({
          chain: z.array(nodeSchema).min(1),
          context: postPolicyEffectiveBodySchema,
        }),
        tags: ["policy"],
      },
    },
    async (req) => {
      const { chain, context } = req.body as {
        chain: PolicyScopeNode[];
        context?: Record<string, unknown>;
      };
      return repo.resolveForChain(chain, context ?? {});
    }
  );

  /**
   * Read-through Inspector for a concrete item: the canonical chain is built from the descriptor and
   * resolved. This is the SAME entry every domain consumer uses (`policy.effectiveFor`), so the UI and
   * the acquisition/monitor code cannot diverge.
   */
  app.post(
    "/policy/for",
    {
      schema: {
        body: descriptorSchema.extend({ context: postPolicyEffectiveBodySchema }),
        tags: ["policy"],
      },
    },
    async (req) => {
      const b = req.body as PolicyDescriptor & { context?: Record<string, unknown> };
      const { context, ...descriptor } = b;
      const [policy, explanationContext] = await Promise.all([
        repo.effectiveFor(descriptor, context ?? {}),
        explanationContextFor(db, descriptor),
      ]);
      return { ...policy, explanationContext };
    }
  );

  /**
   * Descriptor-based simulation for the Inspector. The server derives the same canonical chain as
   * effectiveFor, preventing browser-side hierarchy copies from drifting from real product decisions.
   */
  app.post(
    "/policy/for/simulate",
    {
      schema: {
        body: z.object({
          descriptor: descriptorSchema,
          overrides: z.array(simulationOverrideSchema).min(1),
          context: postPolicyEffectiveBodySchema,
        }),
        tags: ["policy"],
      },
    },
    async (req) => {
      const b = req.body as {
        descriptor: PolicyDescriptor;
        overrides: SimulationOverride[];
        context?: Record<string, unknown>;
      };
      const [policy, explanationContext] = await Promise.all([
        repo.simulateFor(b.descriptor, b.overrides, b.context ?? {}),
        explanationContextFor(db, b.descriptor),
      ]);
      return { ...policy, explanationContext };
    }
  );

  /** Simulate a change without persisting ("what would change?"). Kept for chain-oriented callers. */
  app.post(
    "/policy/simulate",
    {
      schema: {
        body: z.object({
          chain: z.array(nodeSchema).min(1),
          overrides: z.array(simulationOverrideSchema),
          context: postPolicyEffectiveBodySchema,
        }),
        tags: ["policy"],
      },
    },
    async (req) => {
      const b = req.body as {
        chain: PolicyScopeNode[];
        overrides: SimulationOverride[];
        context?: Record<string, unknown>;
      };
      return repo.simulate(b.chain, b.overrides, b.context ?? {});
    }
  );

  /** Set/merge fields (explicit override) on a scope node. */
  app.put(
    "/policy/:scopeType/:scopeId",
    {
      schema: {
        params: z.object({
          scopeType: z.enum(SCOPE_TYPES),
          scopeId: putPolicyByScopeTypeByScopeIdParamsSchema,
        }),
        body: putPolicyByScopeTypeByScopeIdBodySchema,
        tags: ["policy"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { scopeType, scopeId } = req.params as { scopeType: PolicyScopeType; scopeId: string };
      const b = req.body as {
        fields: PolicyDocument;
        conditions?: PolicyCondition[];
        priority?: number;
        note?: string;
      };
      const id = await repo.setFields(
        { scopeType, scopeId: scopeId === "global" ? null : scopeId },
        b.fields,
        {
          ...(b.conditions ? { conditions: b.conditions } : {}),
          ...(b.priority !== undefined ? { priority: b.priority } : {}),
          ...(b.note ? { note: b.note } : {}),
          actor: req.id,
        }
      );
      return { id };
    }
  );

  /** Reset a single field to inherited (remove the override). */
  app.delete(
    "/policy/:scopeType/:scopeId/fields/:field",
    {
      schema: {
        params: z.object({
          scopeType: z.enum(SCOPE_TYPES),
          scopeId: putPolicyByScopeTypeByScopeIdParamsSchema,
          field: putPolicyByScopeTypeByScopeIdParamsSchema,
        }),
        tags: ["policy"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { scopeType, scopeId, field } = req.params as {
        scopeType: PolicyScopeType;
        scopeId: string;
        field: string;
      };
      await repo.resetField(
        { scopeType, scopeId: scopeId === "global" ? null : scopeId },
        field,
        req.id
      );
      return { reset: field };
    }
  );

  app.get(
    "/policy/templates",
    { schema: { querystring: getPolicyTemplatesQuerySchema, tags: ["policy"] } },
    async (req) => {
      const { domain } = req.query as { domain?: string };
      return { templates: await repo.listTemplates(domain) };
    }
  );

  app.post(
    "/policy/templates",
    { schema: { body: postPolicyTemplatesBodySchema, tags: ["policy"] } },
    async (req, reply) => {
      requireAdmin(req);
      const b = req.body as { name: string; domain?: string | null; fields: PolicyDocument };
      const id = await repo.createTemplate({
        name: b.name,
        domain: b.domain ?? null,
        fields: b.fields,
      });
      reply.code(201);
      return { id };
    }
  );

  /** Bulk-apply fields onto many scope nodes. */
  app.post(
    "/policy/bulk",
    {
      schema: {
        body: z.object({ nodes: z.array(nodeSchema).min(1), fields: postPolicyBulkBodySchema }),
        tags: ["policy"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const b = req.body as { nodes: PolicyScopeNode[]; fields: PolicyDocument };
      return { ids: await repo.bulkAssign(b.nodes, b.fields, { actor: req.id }) };
    }
  );
}
