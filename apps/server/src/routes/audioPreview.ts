import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { renderAudioPreview, type AudioPreviewTarget } from "../services/audioPreview.js";

/** Authenticated inspection fragments, never a public original-media/download endpoint. */
export function registerAudioPreviewRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const serve = async (req: FastifyRequest, reply: FastifyReply, target: AudioPreviewTarget) => {
    await currentAdminReadScope(req, db);
    if (req.headers.range)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        "Audio preview serves one bounded fragment without source byte ranges.",
        416
      );
    const controller = new AbortController(),
      abort = () => controller.abort(),
      closed = () => {
        if (!reply.raw.writableEnded) abort();
      };
    req.raw.once("aborted", abort);
    reply.raw.once("close", closed);
    try {
      const clip = await renderAudioPreview(
        db,
        runtime,
        target,
        () => currentAdminReadScope(req, db),
        controller.signal
      );
      reply
        .header("Cache-Control", "private, no-store")
        .header("Vary", "Cookie")
        .header("X-Content-Type-Options", "nosniff")
        .header("Accept-Ranges", "none")
        .header("Content-Type", "audio/wav")
        .header("Content-Length", clip.body.length)
        .header("X-Mediarr-Preview-Duration", clip.durationSeconds)
        .header("X-Mediarr-Preview-Max-Duration", 30)
        .header("X-Mediarr-Preview-Encoding", "pcm-s16le-stereo-48000");
      if (clip.sourceDurationSeconds !== null)
        reply.header("X-Mediarr-Source-Duration", clip.sourceDurationSeconds);
      return reply.send(clip.body);
    } finally {
      req.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", closed);
    }
  };
  app.get(
    "/audiobooks/:editionId/representations/:representationId/audio-preview",
    {
      exposeHeadRoute: false,
      schema: {
        params: z.object({ editionId: z.uuid(), representationId: z.uuid() }).strict(),
        querystring: z.object({}).strict(),
        tags: ["audiobooks"],
      },
    },
    (req, reply) =>
      serve(req, reply, {
        kind: "audiobook",
        ...(req.params as { editionId: string; representationId: string }),
      })
  );
  app.get(
    "/podcasts/:showId/episodes/:episodeId/audio-preview",
    {
      exposeHeadRoute: false,
      schema: {
        params: z.object({ showId: z.uuid(), episodeId: z.uuid() }).strict(),
        querystring: z.object({}).strict(),
        tags: ["podcasts"],
      },
    },
    (req, reply) =>
      serve(req, reply, {
        kind: "podcast",
        ...(req.params as { showId: string; episodeId: string }),
      })
  );
}
