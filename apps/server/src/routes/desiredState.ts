import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  definitionsSchema,
  putPolicyDesiredStateByNameModeBodySchema,
  putPolicyDesiredStateByNameModeParamsSchema,
  postPolicySourcesBodySchema,
  putPolicySourcesByIdPinParamsSchema,
  putPolicySourcesByIdPinBodySchema,
} from "@mediarr/contracts/requests/desiredState";
import type { Db } from "@mediarr/database";
import { SafeHttpClient, sanitizeForEgress } from "@mediarr/networking";
import {
  DesiredStateDuplicateIdentityError,
  DesiredStateManager,
  DesiredStatePinChangedError,
  DesiredStateRevisionConflictError,
  mapTrashFormat,
  validateDesiredFormats,
  type DesiredCustomFormat,
  type TrashFormat,
} from "@mediarr/release-engine";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { fetchPolicyDocument } from "../services/policySourceFetch.js";

/**
 * Desired-state routes (§26–§33).
 *
 * Preview is a pure read and stays available in every runtime mode: understanding a change must
 * never require permission to make one. Sync writes, so it is gated like any other mutation.
 */

/**
 * Definitions are supplied by the caller (an import, a paste, a fetched guide bundle) rather than
 * fetched from a hardcoded upstream: Mediarr does not contact a source nobody configured, and the
 * TRaSH format shape is mapped through the existing, tested mapper.
 */

function toDesired(body: z.infer<typeof definitionsSchema>): DesiredCustomFormat[] {
  if (Boolean(body.formats) === Boolean(body.trashFormats))
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.supply_exactly_one_of_formats_a6456584d1"),
      400
    );
  try {
    const formats: DesiredCustomFormat[] = body.formats
      ? body.formats.map((f) => ({
          name: f.name,
          spec: f.spec as DesiredCustomFormat["spec"],
          mediaDomains: f.mediaDomains ?? null,
          trashId: f.trashId ?? null,
        }))
      : body.trashFormats!.map((raw) => {
          const mapped = mapTrashFormat(raw as TrashFormat);
          if (!mapped.format || mapped.unsupported.length)
            throw new Error(
              `Unsupported guide format: ${mapped.unsupported.join("; ") || "empty definition"}`
            );
          return mapped.format;
        });
    formats.forEach((format) => validateDesiredFormats([format]));
    return formats;
  } catch (error) {
    throw new AppError(ErrorCode.VALIDATION_FAILED, (error as Error).message, 400);
  }
}

function rethrowDesiredStateError(error: unknown): never {
  if (error instanceof DesiredStateDuplicateIdentityError) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.definitions_contain_duplicate_identity_2133e4c6a2", {
        apiValue0: `${error.field}`,
      }),
      400,
      { field: error.field, value: error.value }
    );
  }
  if (error instanceof DesiredStatePinChangedError) {
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.source_pin_changed_while_the_2e876383ff"),
      409,
      { sourceId: error.sourceId, expectedRevision: error.expectedRevision }
    );
  }
  if (error instanceof DesiredStateRevisionConflictError) {
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.definition_revision_does_not_match_2dc3d4f42e"),
      409,
      {
        sourceId: error.sourceId,
        pinnedRevision: error.pinnedRevision,
        requestedRevision: error.requestedRevision,
      }
    );
  }
  throw error;
}

export function registerDesiredStateRoutes(app: FastifyInstance, db: Db): void {
  const manager = new DesiredStateManager(db);

  app.get("/policy/sources", { schema: { tags: ["policy"] } }, async (req) => {
    requireAdmin(req);
    const sources = await manager.listSources();
    return {
      sources: sources.map((s) => ({
        id: s.id,
        name: s.name,
        // A configured source URL may be signed or contain legacy userinfo. The source identity is
        // useful to an operator, but browser responses must never disclose embedded credentials.
        url: sanitizeForEgress(s.url).value,
        pinnedRevision: s.pinned_revision,
        lastSyncedRevision: s.last_synced_revision,
        lastSyncedAt: s.last_synced_at,
        lastError: sanitizeForEgress(s.last_error).value,
        enabled: s.enabled === 1,
        autoAdopt: s.auto_adopt === 1,
        /** the pin has moved but nothing has applied it yet — the state that needs a sync */
        pendingRevision: s.pinned_revision !== null && s.pinned_revision !== s.last_synced_revision,
      })),
    };
  });

  app.post(
    "/policy/sources",
    {
      schema: {
        body: postPolicySourcesBodySchema,
        tags: ["policy"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        name: string;
        url?: string | null;
        pinnedRevision?: string | null;
        autoAdopt: boolean;
      };
      const id = await manager.createSource({
        name: body.name,
        url: body.url ?? null,
        pinnedRevision: body.pinnedRevision ?? null,
        autoAdopt: body.autoAdopt,
      });
      reply.code(201);
      return { id };
    }
  );

  /** Move the pin. Applies nothing — the operator previews the resulting diff first. */
  app.put(
    "/policy/sources/:id/pin",
    {
      schema: {
        params: putPolicySourcesByIdPinParamsSchema,
        body: putPolicySourcesByIdPinBodySchema,
        tags: ["policy"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { revision } = req.body as { revision: string | null };
      await manager.pin(id, revision);
      return { id, pinnedRevision: revision, applied: false };
    }
  );

  /** DESIRED vs CURRENT vs DRIFT for every item. Pure read. */
  app.get("/policy/desired-state", { schema: { tags: ["policy"] } }, async (req) => {
    requireAdmin(req);
    const items = await manager.computeState();
    const counts = items.reduce<Record<string, number>>(
      (acc, i) => ({ ...acc, [i.status]: (acc[i.status] ?? 0) + 1 }),
      {}
    );
    return { items, counts };
  });

  /**
   * Fetch the definition document from the source's configured URL (TODO 79). Read-only: the
   * operator previews and syncs the returned document through the routes below.
   */
  const sourceHttp = new SafeHttpClient({ allowPrivateHosts: [] });
  app.get(
    "/policy/sources/:id/document",
    { schema: { params: putPolicySourcesByIdPinParamsSchema, tags: ["policy"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const source = (await manager.listSources()).find((s) => s.id === id);
      if (!source)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.policy_source_not_found_7bab04ebf2"),
          404
        );
      if (!source.url)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.this_source_has_no_url_4df8357b72"),
          400
        );
      try {
        const document = await fetchPolicyDocument(sourceHttp, source.url);
        // the definitions are returned verbatim (they are what preview reviews); URLs are redacted
        return { ...document, failed: sanitizeForEgress(document.failed).value };
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.could_not_fetch_the_source_c0eeed458b", {
            apiValue0: `${sanitizeForEgress((error as Error).message).value}`,
          }),
          400
        );
      }
    }
  );

  /** What a sync WOULD do. Writes nothing. */
  app.post(
    "/policy/sources/:id/preview",
    {
      schema: {
        params: putPolicySourcesByIdPinParamsSchema,
        body: definitionsSchema,
        tags: ["policy"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as z.infer<typeof definitionsSchema>;
      try {
        return await manager.previewSync(id, toDesired(body), body.revision ?? null);
      } catch (error) {
        rethrowDesiredStateError(error);
      }
    }
  );

  /** Apply it. The preview is recomputed server-side — a client-supplied plan is not trusted. */
  app.post(
    "/policy/sources/:id/sync",
    {
      schema: {
        params: putPolicySourcesByIdPinParamsSchema,
        body: definitionsSchema,
        tags: ["policy"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as z.infer<typeof definitionsSchema>;
      try {
        return await manager.applySync(id, toDesired(body), body.revision ?? null);
      } catch (error) {
        rethrowDesiredStateError(error);
      }
    }
  );

  /** Record a decision about one item: own it, ignore it, or hand it back to the source. */
  app.put(
    "/policy/desired-state/:name/mode",
    {
      schema: {
        params: putPolicyDesiredStateByNameModeParamsSchema,
        body: putPolicyDesiredStateByNameModeBodySchema,
        tags: ["policy"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { name } = req.params as { name: string };
      const body = req.body as { mode: "managed" | "override" | "ignored"; reason?: string | null };
      const result = await manager.setMode(name, body.mode, body.reason ?? null);
      if (!result.updated)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.item_is_not_managed_2ff2e47017"),
          404
        );
      return { name, mode: body.mode };
    }
  );

  /** Accept a local edit as the new baseline — drift is measured from it afterwards. */
  app.post(
    "/policy/desired-state/:name/accept-drift",
    { schema: { params: putPolicyDesiredStateByNameModeParamsSchema, tags: ["policy"] } },
    async (req) => {
      requireAdmin(req);
      const { name } = req.params as { name: string };
      const result = await manager.acceptDrift(name);
      if (!result.accepted)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.item_is_not_managed_2ff2e47017"),
          404
        );
      return { name, accepted: true };
    }
  );
}
