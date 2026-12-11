import { createHash } from "node:crypto";
import { AppError,ErrorCode,recentFormatTestRequestSchema,recentFormatTestResponseSchema } from "@mediarr/contracts";
import { nowIso,type Db } from "@mediarr/database";
import type { FastifyInstance,FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { SESSION_COOKIE } from "../services/sessions.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { testRecentFormat,assertRecentFormatVersion } from "../services/recentFormatTest.js";
async function currentRead(req:FastifyRequest,db:Db){
  const actor=requireAdmin(req),signed=req.cookies[SESSION_COOKIE],unsigned=signed?req.unsignCookie(signed):null,token=unsigned?.valid?unsigned.value:null;
  const current=token?await db.selectFrom("sessions").innerJoin("users","users.id","sessions.user_id").select(["users.id","users.role","users.disabled_at","sessions.expires_at"]).where("sessions.token_hash","=",createHash("sha256").update(token).digest("hex")).executeTakeFirst():null;
  if(!current || current.id!==actor.id || current.role!=="admin" || current.disabled_at!==null || current.expires_at<=nowIso())throw new AppError(ErrorCode.FORBIDDEN,"Current administrator session is unavailable",403);
  const privacy=await freshPrivacyScope(req,db);return {key:JSON.stringify([actor.id,current.role,privacy.adult]),adult:privacy.adult};
}
/** Read-only POST: no provider calls, saved drafts, decisions, jobs or acquisitions. */
export function registerRecentFormatTestRoutes(app:FastifyInstance,db:Db){
  app.post("/policy/formats/test-recent",{schema:{body:recentFormatTestRequestSchema,response:{200:recentFormatTestResponseSchema},tags:["studio"]}},async(req,reply)=>{
    const controller=new AbortController(),abort=()=>controller.abort(new Error("Recent format test disconnected")),close=()=>{if(!reply.raw.writableEnded)abort();};req.raw.once("aborted",abort);reply.raw.once("close",close);if(req.raw.aborted || reply.raw.destroyed)abort();
    try{
      const body=recentFormatTestRequestSchema.parse(req.body),before=await currentRead(req,db);controller.signal.throwIfAborted();
      const result=await testRecentFormat(db,body,{adult:before.adult},controller.signal);
      const after=await currentRead(req,db);if(after.key!==before.key)throw new AppError(ErrorCode.FORBIDDEN,"Recent format read scope changed",403);
      await assertRecentFormatVersion(db,body);controller.signal.throwIfAborted();return result;
    }finally{req.raw.off("aborted",abort);reply.raw.off("close",close);}
  });
}
