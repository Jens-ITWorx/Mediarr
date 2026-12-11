import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql,type Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import {
  previewReaderBinding,
  saveReaderBinding,
  readReaderProgress,
  readerSourceError,
  type ReaderProgressRead,
} from "../services/readingProgress.js";

export function registerReadingProgressRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation"> & {
    workbench: { roots: () => RegisteredRoot[] };
    readerProgress: ReaderProgressRead;
  }
) {
  const params = z.object({ id: z.uuid() }).strict();
  app.get("/reading-progress/connections", { schema: { querystring:z.object({}).strict(),tags:["integrations"] } }, async(req,reply)=>{
    const scope=await currentVideoComparisonScope(req,db);
    const rows=await db.selectFrom("integrations").select(["id","kind",sql<string>`case when length(name) <= 512 then name else kind end`.as("name")]).where("kind","in",["komga","kavita"]).where("enabled","=",1).orderBy("name").orderBy("id").limit(101).execute();
    if((await currentVideoComparisonScope(req,db)).key!==scope.key)throw new AppError(ErrorCode.FORBIDDEN,"Current reading permission changed",403);
    reply.header("Cache-Control","private, no-store").header("Vary","Cookie");
    return{connections:rows.slice(0,100),incomplete:rows.length>100};
  });
  async function scoped<T>(
    req: FastifyRequest,
    reply: FastifyReply,
    admin: boolean,
    run: (key: string, signal: AbortSignal) => Promise<T>
  ) {
    const controller = new AbortController(),
      abort = () => controller.abort(),
      closed = () => {
        if (!reply.raw.writableEnded) abort();
      };
    req.raw.once("aborted", abort);
    reply.raw.once("close", closed);
    if (req.raw.aborted) abort();
    try {
      const capture = () =>
          admin ? currentAdminReadScope(req, db) : currentVideoComparisonScope(req, db),
        scope = await capture();
      const result = await run(scope.key, controller.signal);
      if ((await capture()).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current reading permission changed", 403);
      controller.signal.throwIfAborted();
      reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
      return result;
    } catch (error) {
      readerSourceError(error);
    } finally {
      req.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", closed);
    }
  }
  app.post(
    "/integrations/:id/reading-progress/preview",
    {
      schema: {
        params,
        body: z
          .object({ fileAssetId: z.uuid(), remoteItemId: z.string().min(1).max(128) })
          .strict(),
        querystring: z.object({}).strict(),
        tags: ["integrations"],
      },
    },
    (req, reply) =>
      scoped(req, reply, true, (actor, signal) => {
        const body = req.body as { fileAssetId: string; remoteItemId: string };
        return previewReaderBinding(
          db,
          (req.params as { id: string }).id,
          body.fileAssetId,
          body.remoteItemId,
          actor,
          () => runtime.workbench.roots(),
          runtime.readerProgress,
          signal
        );
      })
  );
  app.put(
    "/integrations/:id/reading-progress-binding",
    {
      schema: {
        params,
        body: z.object({ previewToken: z.uuid() }).strict(),
        querystring: z.object({}).strict(),
        tags: ["integrations"],
      },
    },
    (req, reply) =>
      scoped(req, reply, true, (actor, signal) =>
        saveReaderBinding(
          db,
          (req.params as { id: string }).id,
          (req.body as { previewToken: string }).previewToken,
          actor,
          () => runtime.workbench.roots(),
          runtime.readerProgress,
          currentAdminDatabaseWrite(req, runtime, "reader.binding.edit"),
          signal
        )
      )
  );
  app.post(
    "/integrations/:id/reading-progress/read",
    {
      schema: {
        params,
        body: z.object({ fileAssetId: z.uuid() }).strict(),
        querystring: z.object({}).strict(),
        tags: ["integrations"],
      },
    },
    (req, reply) =>
      scoped(req, reply, false, (_actor, signal) =>
        readReaderProgress(
          db,
          (req.params as { id: string }).id,
          (req.body as { fileAssetId: string }).fileAssetId,
          () => runtime.workbench.roots(),
          runtime.readerProgress,
          signal
        )
      )
  );
}
