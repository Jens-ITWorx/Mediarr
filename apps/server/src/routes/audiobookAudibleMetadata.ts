import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import {
  previewAudiobookAudibleMetadata,
  saveAudiobookAudibleMetadata,
  type AudibleMetadataRead,
} from "../services/audiobookAudibleMetadata.js";
import type { Runtime } from "../services/runtime.js";

export function registerAudiobookAudibleMetadataRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation"> & {
    workbench: { roots: () => RegisteredRoot[] };
    audiobookAudibleMetadata: AudibleMetadataRead;
  }
) {
  const params = z.object({ id: z.uuid() }).strict();
  app.post(
    "/audiobooks/:id/audible-proposal/preview",
    {
      schema: {
        params,
        body: z
          .object({
            integrationId: z.uuid(),
            asin: z.string().regex(/^[A-Z0-9]{10}$/),
            representationId: z.uuid(),
          })
          .strict(),
        tags: ["audiobooks"],
      },
    },
    async (req, reply) => {
      const controller = new AbortController(),
        abort = () => controller.abort(),
        closed = () => {
          if (!reply.raw.writableEnded) abort();
        };
      req.raw.once("aborted", abort);
      reply.raw.once("close", closed);
      try {
        const scope = await currentAdminReadScope(req, db);
        const result = await previewAudiobookAudibleMetadata(
          db,
          (req.params as { id: string }).id,
          req.body as { integrationId: string; asin: string; representationId: string },
          scope.key,
          () => runtime.workbench.roots(),
          runtime.audiobookAudibleMetadata,
          controller.signal
        );
        if ((await currentAdminReadScope(req, db)).key !== scope.key)
          throw new AppError(
            ErrorCode.FORBIDDEN,
            "Current administrator or privacy scope changed",
            403
          );
        controller.signal.throwIfAborted();
        reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
        return result;
      } finally {
        req.raw.removeListener("aborted", abort);
        reply.raw.removeListener("close", closed);
      }
    }
  );
  app.put(
    "/audiobooks/:id/audible-proposal",
    {
      schema: {
        params,
        body: z
          .object({
            previewToken: z.uuid(),
            applyNarrator: z.boolean(),
            applyChapterTitles: z.boolean(),
            applyCover: z.boolean().optional(),
            replaceLockedCover: z.boolean().optional(),
          })
          .strict(),
        tags: ["audiobooks"],
      },
    },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      return saveAudiobookAudibleMetadata(
        db,
        (req.params as { id: string }).id,
        req.body as {
          previewToken: string;
          applyNarrator: boolean;
          applyChapterTitles: boolean;
          applyCover?: boolean;
          replaceLockedCover?: boolean;
        },
        scope.key,
        () => runtime.workbench.roots(),
        currentAdminDatabaseWrite(req, runtime, "audiobooks.audible-metadata.edit")
      );
    }
  );
}
