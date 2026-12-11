import { createHash } from "node:crypto";
import { AppError,ErrorCode,formatScoreMatrixQuerySchema,formatScoreMatrixSnapshotSchema,formatScoreMatrixApplySchema,formatScoreMatrixReceiptSchema } from "@mediarr/contracts";
import { nowIso,type Db } from "@mediarr/database";
import type { FastifyInstance,FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { SESSION_COOKIE } from "../services/sessions.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { audioProfileAuthority } from "../services/audioProfilePolicy.js";
import { readFormatScoreMatrix,applyFormatScoreMatrix } from "../services/formatScoreMatrix.js";
import type { Runtime } from "../services/runtime.js";
async function scope(req:FastifyRequest,db:Db){
  const actor=requireAdmin(req),signed=req.cookies[SESSION_COOKIE],unsigned=signed?req.unsignCookie(signed):null,token=unsigned?.valid?unsigned.value:null;
  const current=token?await db.selectFrom("sessions").innerJoin("users","users.id","sessions.user_id").select(["users.id","users.role","users.disabled_at","sessions.expires_at"]).where("sessions.token_hash","=",createHash("sha256").update(token).digest("hex")).executeTakeFirst():null;
  if(!current || current.id!==actor.id || current.role!=="admin" || current.disabled_at!==null || current.expires_at<=nowIso())throw new AppError(ErrorCode.FORBIDDEN,"Current administrator session is unavailable",403);
  return JSON.stringify([current.id,current.role,(await freshPrivacyScope(req,db)).adult]);
}
export function registerFormatScoreMatrixRoutes(app:FastifyInstance,db:Db,runtime:Runtime){
  app.get("/policy/format-score-matrix",{schema:{querystring:formatScoreMatrixQuerySchema,response:{200:formatScoreMatrixSnapshotSchema},tags:["studio"]}},async(req,reply)=>{
    const controller=new AbortController(),abort=()=>controller.abort(new Error("Score matrix read disconnected")),close=()=>{if(!reply.raw.writableEnded)abort();};req.raw.once("aborted",abort);reply.raw.once("close",close);if(req.raw.aborted || reply.raw.destroyed)abort();
    try{const before=await scope(req,db),query=formatScoreMatrixQuerySchema.parse(req.query);controller.signal.throwIfAborted();
      const result=await readFormatScoreMatrix(db,{profileIds:query.profileIds,offset:query.offset,limit:query.limit,...(query.expectedCatalogRevision!==undefined?{expectedCatalogRevision:query.expectedCatalogRevision}:{})},controller.signal);
      if(await scope(req,db)!==before)throw new AppError(ErrorCode.FORBIDDEN,"Score matrix read scope changed",403);controller.signal.throwIfAborted();return result;
    }finally{req.raw.off("aborted",abort);reply.raw.off("close",close);}
  });
  app.put("/policy/format-score-matrix",{schema:{body:formatScoreMatrixApplySchema,response:{200:formatScoreMatrixReceiptSchema},tags:["studio"]}},async req=>{
    const actor=requireAdmin(req),authorize=currentAdminDatabaseWrite(req,runtime,"policy.format-score-matrix.update"),audio=audioProfileAuthority(req);
    try{return await applyFormatScoreMatrix(db,req.body,actor.id,async(trx,hasAudio)=>{await authorize(trx);if(hasAudio)await audio(trx);});}
    catch(error){if(error && typeof error==="object" && "code" in error && ["55P03","40P01","40001","SQLITE_BUSY","SQLITE_BUSY_SNAPSHOT"].includes(String(error.code)))throw new AppError(ErrorCode.CONFLICT,"Profile configuration changed concurrently; reload the matrix",409);throw error;}
  });
}
