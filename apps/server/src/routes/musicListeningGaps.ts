import type {FastifyInstance} from "fastify";
import {z} from "zod";
import {AppError,ErrorCode} from "@mediarr/contracts";
import type {Db} from "@mediarr/database";
import {currentAdminReadScope} from "../services/currentAdminReadScope.js";
import {musicListeningGapInput,previewMusicListeningGaps,type MusicListeningGapReads} from "../services/musicListeningGaps.js";

export function registerMusicListeningGapRoutes(app:FastifyInstance,db:Db,runtime:{musicListeningGaps:MusicListeningGapReads}){
 app.post("/integrations/:id/music-listening-gaps/preview",{schema:{params:z.object({id:z.uuid()}).strict(),body:musicListeningGapInput,querystring:z.object({}).strict(),tags:["music"]}},async(req,reply)=>{
  const actor=await currentAdminReadScope(req,db),controller=new AbortController(),abort=()=>controller.abort(),close=()=>{if(!reply.raw.writableEnded)abort();};req.raw.once("aborted",abort);reply.raw.once("close",close);if(req.raw.aborted)abort();
  try{
   const assertCurrent=async()=>{controller.signal.throwIfAborted();if((await currentAdminReadScope(req,db)).key!==actor.key)throw new AppError(ErrorCode.FORBIDDEN,"Current listening recommendation permission changed",403);};
   const result=await previewMusicListeningGaps(db,(req.params as{id:string}).id,req.body,runtime.musicListeningGaps,{assertCurrent,signal:controller.signal});await assertCurrent();reply.header("Cache-Control","private, no-store").header("Vary","Cookie");return result;
  }catch(error){controller.signal.throwIfAborted();if(error instanceof AppError)throw error;throw new AppError(ErrorCode.INTERNAL,"Listening recommendations are temporarily unavailable",503);}
  finally{req.raw.removeListener("aborted",abort);reply.raw.removeListener("close",close);}
 });
}
