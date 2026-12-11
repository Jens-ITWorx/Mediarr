import type {FastifyInstance} from "fastify";
import {z} from "zod";
import {AppError,ErrorCode} from "@mediarr/contracts";
import type {Db} from "@mediarr/database";
import {currentAdminReadScope} from "../services/currentAdminReadScope.js";
import {createIndexerFaviconService,readIndexerWebsite,saveIndexerWebsite} from "../services/indexerFavicon.js";
import {currentAdminDatabaseWrite} from "../services/currentAdminDatabaseWrite.js";
import type {Runtime} from "../services/runtime.js";

export function registerIndexerFaviconRoutes(app:FastifyInstance,db:Db,runtime:Pick<Runtime,"authorizeDatabaseMutation">){
 const read=createIndexerFaviconService(db);
 const params=z.object({id:z.uuid()}).strict(),querystring=z.object({}).strict();
 app.get("/indexers/:id/website",{schema:{params,querystring,tags:["indexers"]}},async(req,reply)=>{
  const actor=await currentAdminReadScope(req,db),result=await readIndexerWebsite(db,(req.params as{id:string}).id);if((await currentAdminReadScope(req,db)).key!==actor.key)throw new AppError(ErrorCode.FORBIDDEN,"Current indexer website permission changed",403);reply.header("Cache-Control","private, no-store").header("Vary","Cookie");return result;
 });
 app.put("/indexers/:id/website",{schema:{params,querystring,body:z.object({websiteOrigin:z.string().min(1).max(2048).nullable(),expectedRevision:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),tags:["indexers"]}},async(req,reply)=>{
  await currentAdminReadScope(req,db);const body=req.body as{websiteOrigin:string|null;expectedRevision:string};const result=await saveIndexerWebsite(db,(req.params as{id:string}).id,body.websiteOrigin,body.expectedRevision,currentAdminDatabaseWrite(req,runtime,"indexer.website.edit"));reply.header("Cache-Control","private, no-store").header("Vary","Cookie");return result;
 });
 app.get("/indexers/:id/favicon",{exposeHeadRoute:false,config:{compress:false},schema:{params:z.object({id:z.uuid()}).strict(),querystring:z.object({}).strict(),tags:["indexers"]}},async(req,reply)=>{
  const actor=await currentAdminReadScope(req,db),controller=new AbortController(),abort=()=>controller.abort(),close=()=>{if(!reply.raw.writableEnded)abort();};req.raw.once("aborted",abort);reply.raw.once("close",close);if(req.raw.aborted)abort();
  try{
   const assertCurrent=async()=>{controller.signal.throwIfAborted();if((await currentAdminReadScope(req,db)).key!==actor.key)throw new AppError(ErrorCode.FORBIDDEN,"Current indexer icon permission changed",403);};
   const result=await read((req.params as{id:string}).id,{assertCurrent,signal:controller.signal});await assertCurrent();reply.header("Cache-Control","private, no-store").header("Vary","Cookie").header("X-Content-Type-Options","nosniff").header("Cross-Origin-Resource-Policy","same-origin");
   if(result.status==="fallback")return reply.header("X-Mediarr-Favicon-Reason",result.reasonCode).code(204).send();
   return reply.header("Content-Type",result.contentType).header("Content-Length",String(result.body.length)).send(result.body);
  }finally{req.raw.removeListener("aborted",abort);reply.raw.removeListener("close",close);}
 });
}
