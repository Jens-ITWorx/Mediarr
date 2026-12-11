import type { AcquisitionSourceView } from "@mediarr/contracts/list-responses";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  putExtensionsByIdEnabledBodySchema,
  getExtensionsAcquisitionSourcesQuerySchema,
  getExtensionsByIdHealthParamsSchema,
} from "@mediarr/contracts/requests/extensions";
import type { Db } from "@mediarr/database";
import { sourcesFor } from "@mediarr/extensions";
import { sanitizeForEgress } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import {
  DISABLEABLE_EXTENSIONS,
  disabledExtensions,
  setExtensionEnabled,
} from "../services/extensionToggles.js";
import type { Runtime } from "../services/runtime.js";

export function registerExtensionRoutes(app: FastifyInstance, runtime: Runtime, db: Db): void {
  app.get("/extensions", { schema: { tags: ["extensions"] } }, async () => {
    const disabled = await disabledExtensions(db);
    const statusById = new Map(runtime.extensions.statuses().map((status) => [status.id, status]));
    return {
      apiVersion: 1,
      executionModel: "statically-linked" as const,
      extensions: runtime.extensions.manifests().map((extension) => ({
        ...extension,
        status: statusById.get(extension.id) ?? null,
        enabled: !disabled.has(extension.id),
        // null: a core seam that cannot be switched off; otherwise what disabling stops
        disableEffect: DISABLEABLE_EXTENSIONS[extension.id] ?? null,
      })),
    };
  });

  /** Run one extension's declared health check now (Plugin Manager); the detail is sanitized. */
  app.get(
    "/extensions/:id/health",
    {
      schema: {
        params: getExtensionsByIdHealthParamsSchema,
        tags: ["extensions"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      if (!runtime.extensions.manifests().some((manifest) => manifest.id === id))
        return { status: null };
      const status = await runtime.extensions.checkHealth(id);
      return { status: { ...status, detail: sanitizeForEgress(status.detail).value } };
    }
  );

  /** Switch one disableable extension on or off (TODO 319); the runtime path checks it. */
  app.put(
    "/extensions/:id/enabled",
    {
      schema: {
        params: getExtensionsByIdHealthParamsSchema,
        body: putExtensionsByIdEnabledBodySchema,
        tags: ["extensions"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { enabled } = req.body as { enabled: boolean };
      if (!(id in DISABLEABLE_EXTENSIONS))
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.this_extension_cannot_be_disabled_3ac961b0a6"),
          400
        );
      await setExtensionEnabled(db, id, enabled);
      return { id, enabled };
    }
  );

  /** Which acquisition sources exist and are usable now, optionally for one resource (TODO 198). */
  app.get(
    "/extensions/acquisition-sources",
    {
      schema: {
        querystring: getExtensionsAcquisitionSourcesQuerySchema,
        tags: ["extensions"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { resourceRef } = req.query as { resourceRef?: string };
      if (resourceRef)
        return sanitizeForEgress({
          sources: await sourcesFor(runtime.acquisitionSources, resourceRef),
        }).value;
      const all = await Promise.all(
        runtime.acquisitionSources.map(async (source): Promise<AcquisitionSourceView> => ({
          key: source.key,
          kind: source.kind,
          displayName: source.displayName,
          ...(source.displayNameMessage ? { displayNameMessage: source.displayNameMessage } : {}),
          resourceKinds: source.resourceKinds,
          ...(await source.available().catch((error: unknown) => ({
            available: false,
            reason: sanitizeForEgress(error instanceof Error ? error.message : String(error)).value,
          }))),
        }))
      );
      return sanitizeForEgress({ sources: all }).value;
    }
  );
}
