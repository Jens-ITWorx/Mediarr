import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  requestSchema_34828ac332,
  requestSchema_bdd56948bd,
  requestSchema_d045401dd3,
} from "@mediarr/contracts/requests/musicMetadataRefresh";
import type { Db } from "@mediarr/database";
import { LibraryMetadataError } from "@mediarr/domain";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  applyMusicMetadataProposal,
  getMusicMetadataProposal,
  getMusicMetadataRefresh,
  queueMusicMetadataRefresh,
} from "../services/musicMetadataRefresh.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicMetadataRefreshRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const params = requestSchema_34828ac332;
  const proposalParams = params.extend({ jobId: requestSchema_bdd56948bd });
  const body = requestSchema_d045401dd3;
  const path = "/music/albums/:albumId/metadata-refresh";
  const map = async <T>(work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof LibraryMetadataError)
        throw new AppError(
          error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
          error.message,
          error.statusCode
        );
      throw error;
    }
  };
  app.get(path, { schema: { params, tags: ["music"] } }, (req) =>
    map(() =>
      getMusicMetadataRefresh(db, runtime, {
        ...(req.params as z.infer<typeof params>),
        actorUserId: req.sessionUser!.id,
      })
    )
  );
  app.post(path, { schema: { params, body, tags: ["music"] } }, (req) => {
    const actor = requireAdmin(req);
    return map(() =>
      queueMusicMetadataRefresh(db, runtime, {
        ...(req.params as z.infer<typeof params>),
        ...(req.body as z.infer<typeof body>),
        actorUserId: actor.id,
        correlationId: req.id,
      })
    );
  });
  app.get(`${path}/:jobId`, { schema: { params: proposalParams, tags: ["music"] } }, (req) =>
    map(() =>
      getMusicMetadataProposal(db, runtime, {
        ...(req.params as z.infer<typeof proposalParams>),
        actorUserId: req.sessionUser!.id,
      })
    )
  );
  app.post(
    `${path}/:jobId/apply`,
    { schema: { params: proposalParams, body, tags: ["music"] } },
    (req) => {
      const actor = requireAdmin(req);
      return map(() =>
        applyMusicMetadataProposal(db, runtime, {
          ...(req.params as z.infer<typeof proposalParams>),
          ...(req.body as z.infer<typeof body>),
          actorUserId: actor.id,
          correlationId: req.id,
        })
      );
    }
  );
}
