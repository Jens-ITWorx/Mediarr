import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { AudiobookChapterMetadataError, AudiobookFulfillmentConflict } from "@mediarr/audiobooks";
import type { Db } from "@mediarr/database";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { previewAudiobookChapterTitles, saveAudiobookChapterTitles } from "../services/audiobookChapterTitles.js";
export function registerAudiobookChapterTitleRoutes(app:FastifyInstance,db:Db,runtime:Runtime) {
  const params=z.object({id:z.uuid()}).strict();
  const mapped=async<T>(work:()=>Promise<T>)=>{ try{return await work();} catch(error){if(error instanceof AudiobookChapterMetadataError)throw new AppError(error.statusCode===404?ErrorCode.NOT_FOUND:ErrorCode.CONFLICT,error.message,error.statusCode);if(error instanceof AudiobookFulfillmentConflict)throw new AppError(ErrorCode.CONFLICT,"Current edition identity changed; refresh and review again.",409);throw error;} };
  app.get("/audiobooks/:id/chapter-title-proposal",{schema:{params,querystring:z.object({representationId:z.uuid()}).strict(),tags:["audiobooks"]}},async req=>{
    const actor=await currentAdminReadScope(req,db);
    const result=await mapped(()=>previewAudiobookChapterTitles(db,(req.params as{id:string}).id,(req.query as{representationId:string}).representationId,actor.key,()=>runtime.workbench.roots()));
    if((await currentAdminReadScope(req,db)).key!==actor.key)throw new AppError(ErrorCode.FORBIDDEN,"Current administrator or privacy scope changed",403);
    return result;
  });
  app.put("/audiobooks/:id/chapter-titles",{schema:{params,body:z.object({expectedRevision:z.string().regex(/^[a-f0-9]{64}$/),previewToken:z.uuid()}).strict(),tags:["audiobooks"]}},async req=>{
    const actor=await currentAdminReadScope(req,db);
    return mapped(()=>saveAudiobookChapterTitles(db,(req.params as{id:string}).id,req.body as{expectedRevision:string;previewToken:string},actor.key,()=>runtime.workbench.roots(),currentAdminDatabaseWrite(req,runtime,"audiobooks.chapter-titles.edit")));
  });
}
