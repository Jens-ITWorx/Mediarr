import type {FastifyInstance,FastifyRequest,FastifyReply} from "fastify";
import {z} from "zod";
import {AppError,ErrorCode} from "@mediarr/contracts";
import type {Db} from "@mediarr/database";
import type {Runtime} from "../services/runtime.js";
import {currentAdminReadScope} from "../services/currentAdminReadScope.js";
import {currentAdminDatabaseWrite} from "../services/currentAdminDatabaseWrite.js";
import {musicPlaylistPreviewInput,type MusicPlaylistService} from "../services/musicPlaylists.js";

export function registerMusicPlaylistRoutes(app:FastifyInstance,db:Db,runtime:Pick<Runtime,"engine"|"authorizeDatabaseMutation"|"effectBrokerForDatabase">&{musicPlaylists:MusicPlaylistService}){
 const params=z.object({id:z.uuid()}).strict(),querystring=z.object({}).strict(),body=z.object({previewToken:z.uuid()}).strict();
 async function scoped<T>(req:FastifyRequest,reply:FastifyReply,run:(actorId:string,key:string,assertCurrent:()=>Promise<void>,signal:AbortSignal)=>Promise<T>){
  const capture=await currentAdminReadScope(req,db),actorId=req.sessionUser!.id,controller=new AbortController(),abort=()=>controller.abort(),close=()=>{if(!reply.raw.writableEnded)abort();};req.raw.once("aborted",abort);reply.raw.once("close",close);if(req.raw.aborted)abort();
  try{const assertCurrent=async()=>{controller.signal.throwIfAborted();if((await currentAdminReadScope(req,db)).key!==capture.key)throw new AppError(ErrorCode.FORBIDDEN,"Current playlist permission changed",403);};const result=await run(actorId,capture.key,assertCurrent,controller.signal);await assertCurrent();reply.header("Cache-Control","private, no-store").header("Vary","Cookie");return result;}catch(error){controller.signal.throwIfAborted();if(error instanceof AppError)throw error;throw new AppError(ErrorCode.CONFLICT,"Current playlist source is unavailable. Refresh and review again.",409);}finally{req.raw.removeListener("aborted",abort);reply.raw.removeListener("close",close);}
 }
 app.get("/integrations/:id/music-playlists",{schema:{params,querystring,tags:["music"]}},(req,reply)=>scoped(req,reply,()=>runtime.musicPlaylists.list((req.params as{id:string}).id)));
 app.get("/music-playlists/:id",{schema:{params,querystring,tags:["music"]}},(req,reply)=>scoped(req,reply,()=>runtime.musicPlaylists.status((req.params as{id:string}).id)));
 app.post("/integrations/:id/music-playlists/preview",{schema:{params,querystring,body:musicPlaylistPreviewInput,tags:["music"]}},(req,reply)=>scoped(req,reply,(actorId,key,check,signal)=>runtime.musicPlaylists.preview((req.params as{id:string}).id,req.body,actorId,key,check,signal)));
 app.post("/integrations/:id/music-playlists/m3u",{config:{compress:false},schema:{params,querystring,body,tags:["music"]}},async(req,reply)=>{
  const result=await scoped(req,reply,(actorId,key,check,signal)=>runtime.musicPlaylists.download((req.params as{id:string}).id,(req.body as{previewToken:string}).previewToken,actorId,key,check,signal));return reply.header("Content-Type","audio/x-mpegurl; charset=utf-8").header("Content-Disposition",`attachment; filename="${result.filename}"`).header("Content-Length",String(result.body.length)).header("X-Content-Type-Options","nosniff").send(result.body);
 });
 app.post("/integrations/:id/music-playlists/publish",{schema:{params,querystring,body,tags:["music"]}},async(req,reply)=>{
  const result=await scoped(req,reply,(actorId,key,check,signal)=>runtime.musicPlaylists.enqueue((req.params as{id:string}).id,(req.body as{previewToken:string}).previewToken,actorId,key,async trx=>{await currentAdminDatabaseWrite(req,runtime,"music.playlist-publish")(trx);await runtime.effectBrokerForDatabase(trx).require("EXTERNAL_MUTATION","music.playlist-publish");},async(trx,operationId,playlistId)=>(await runtime.engine.enqueueInTransaction(trx,"music.playlist-publish",{operationId},{actorUserId:actorId,resourceRef:`music-playlist:${playlistId}`,maxAttempts:1,timeoutMs:600000})).id,check,signal));return reply.code(202).send(result);
 });
 app.post("/music-playlists/:id/disable",{schema:{params,querystring,body:z.object({expectedRevision:z.uuid(),retire:z.boolean().default(false)}).strict(),tags:["music"]}},(req,reply)=>scoped(req,reply,actorId=>runtime.musicPlaylists.disable((req.params as{id:string}).id,(req.body as{expectedRevision:string}).expectedRevision,actorId,(req.body as{retire:boolean}).retire,currentAdminDatabaseWrite(req,runtime,"music.playlist-policy.disable"))));
}
