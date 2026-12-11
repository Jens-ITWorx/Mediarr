import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import {
  previewMusicPlayCountBinding,
  saveMusicPlayCountBinding,
  readMusicPlayCount,
  musicPlayCountSourceError,
  type MusicPlayCountsRead,
  prepareMusicPlayCountRefresh,
  projectMusicPlayCountCoverage,
  musicPlayCountRefreshStatus,
} from "../services/musicPlayCounts.js";
import { musicPlayCountScopeSchema } from "../services/musicPlayCountCatalog.js";

export function registerMusicPlayCountRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation" | "effectBrokerForDatabase" | "engine"> & {
    workbench: { roots: () => RegisteredRoot[] };
    musicPlayCounts: MusicPlayCountsRead;
  }
) {
  const params = z.object({ id: z.uuid() }).strict();
  app.post("/integrations/:id/music-play-count/coverage",{schema:{params,body:z.object({scope:musicPlayCountScopeSchema,offset:z.number().int().min(0).max(5000).optional(),limit:z.number().int().min(1).max(100).optional()}).strict(),querystring:z.object({}).strict(),tags:["integrations"]}},(req,reply)=>scoped(req,reply,false,async()=>{const body=req.body as{scope:Parameters<typeof projectMusicPlayCountCoverage>[2];offset?:number;limit?:number};return projectMusicPlayCountCoverage(db,(req.params as{id:string}).id,body.scope,()=>runtime.workbench.roots(),{...(body.offset!==undefined?{offset:body.offset}:{}),...(body.limit!==undefined?{limit:body.limit}:{})});}));
  app.post("/integrations/:id/music-play-count/refresh-status",{schema:{params,body:z.object({scope:musicPlayCountScopeSchema}).strict(),querystring:z.object({}).strict(),tags:["integrations"]}},(req,reply)=>scoped(req,reply,false,()=>musicPlayCountRefreshStatus(db,(req.params as{id:string}).id,(req.body as{scope:Parameters<typeof musicPlayCountRefreshStatus>[2]}).scope)));
  app.post("/integrations/:id/music-play-count/refresh",{schema:{params,body:z.object({scope:musicPlayCountScopeSchema}).strict(),querystring:z.object({}).strict(),tags:["integrations"]}},(req,reply)=>scoped(req,reply,true,async(actor,signal)=>{
    const integrationId=(req.params as{id:string}).id,body=req.body as{scope:Parameters<typeof prepareMusicPlayCountRefresh>[2]},userId=req.sessionUser!.id,prepared=await prepareMusicPlayCountRefresh(db,integrationId,body.scope,userId);signal.throwIfAborted();
    const jobId=await db.transaction().execute(async trx=>{
      // Short queue admission fence, not a configuration change; no provider I/O in this transaction.
      await trx.updateTable("integrations").set({settings:sql.ref("settings")}).where("id","=",integrationId).execute();
      if((await currentAdminReadScope(req,trx)).key!==actor)throw new AppError(ErrorCode.FORBIDDEN,"Current music refresh permission changed",403);
      await runtime.effectBrokerForDatabase(trx).require("EXTERNAL_READ", "music.play-counts-refresh");
      const current=await prepareMusicPlayCountRefresh(trx,integrationId,body.scope,userId);if(JSON.stringify(current)!==JSON.stringify(prepared))throw new AppError(ErrorCode.CONFLICT,"Music refresh selection changed",409);
      const active=await musicPlayCountRefreshStatus(trx,integrationId,body.scope);if(active.refreshing&&active.jobId)return active.jobId;
      const id=await runtime.engine.enqueueInTransaction(trx,"music.play-counts-refresh",prepared.payload,{actorUserId:userId,resourceRef:prepared.resourceRef,maxAttempts:1});
      if((await currentAdminReadScope(req,trx)).key!==actor)throw new AppError(ErrorCode.FORBIDDEN,"Current music refresh permission changed",403);signal.throwIfAborted();return id.id;
    });
    reply.code(202);return{jobId};
  }));
  app.get(
    "/music-play-counts/connections",
    { schema: { querystring: z.object({}).strict(), tags: ["integrations"] } },
    async (req, reply) => {
      const scope = await currentVideoComparisonScope(req, db);
      const rows = await db
        .selectFrom("integrations")
        .select([
          "id",
          "kind",
          sql<string>`case when length(name) <= 512 then name else kind end`.as("name"),
        ])
        .where("kind", "in", ["plex", "navidrome"])
        .where("enabled", "=", 1)
        .orderBy("name")
        .orderBy("id")
        .limit(101)
        .execute();
      if ((await currentVideoComparisonScope(req, db)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current music permission changed", 403);
      reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
      return { connections: rows.slice(0, 100), incomplete: rows.length > 100 };
    }
  );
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
        throw new AppError(ErrorCode.FORBIDDEN, "Current music permission changed", 403);
      controller.signal.throwIfAborted();
      reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
      return result;
    } catch (error) {
      musicPlayCountSourceError(error);
    } finally {
      req.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", closed);
    }
  }
  app.post(
    "/integrations/:id/music-play-count/preview",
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
        return previewMusicPlayCountBinding(
          db,
          (req.params as { id: string }).id,
          body.fileAssetId,
          body.remoteItemId,
          actor,
          () => runtime.workbench.roots(),
          runtime.musicPlayCounts,
          signal
        );
      })
  );
  app.put(
    "/integrations/:id/music-play-count-binding",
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
        saveMusicPlayCountBinding(
          db,
          (req.params as { id: string }).id,
          (req.body as { previewToken: string }).previewToken,
          actor,
          () => runtime.workbench.roots(),
          runtime.musicPlayCounts,
          currentAdminDatabaseWrite(req, runtime, "music.play-count-binding.edit"),
          signal
        )
      )
  );
  app.post(
    "/integrations/:id/music-play-count/read",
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
        readMusicPlayCount(
          db,
          (req.params as { id: string }).id,
          (req.body as { fileAssetId: string }).fileAssetId,
          () => runtime.workbench.roots(),
          runtime.musicPlayCounts,
          signal
        )
      )
  );
}
