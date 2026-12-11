import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError,ErrorCode,collectionCatalogueQuerySchema,collectionCatalogueSearchSchema,collectionCatalogueCreateSchema,collectionCatalogueCreateReceiptSchema,collectionMembersReviewSchema,collectionMemberApplySchema,collectionMemberReceiptSchema } from "@mediarr/contracts";
import { nowIso,type Db } from "@mediarr/database";
import type { FastifyInstance,FastifyRequest,FastifyReply } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { SESSION_COOKIE } from "../services/sessions.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { CollectionCatalogue } from "../services/collectionCatalogue.js";
import { createReviewedCollection } from "../services/collectionCatalogueCreate.js";
import { reviewCollectionMembers,applyCollectionMember,type CollectionIdentityEvidence } from "../services/collectionMemberAdd.js";
import type { Runtime } from "../services/runtime.js";
import { searchArtworkUrl } from "./artwork.js";
const idParams=z.object({id:z.string().uuid()}).strict();
async function readScope(req:FastifyRequest,db:Db){
  const actor=requireAdmin(req),signed=req.cookies[SESSION_COOKIE],unsigned=signed?req.unsignCookie(signed):null,token=unsigned?.valid?unsigned.value:null;
  const current=token?await db.selectFrom("sessions").innerJoin("users","users.id","sessions.user_id").select(["users.id","users.role","users.disabled_at","sessions.expires_at"]).where("sessions.token_hash","=",createHash("sha256").update(token).digest("hex")).executeTakeFirst():null;
  if(!current || current.id!==actor.id || current.role!=="admin" || current.disabled_at!==null || current.expires_at<=nowIso())throw new AppError(ErrorCode.FORBIDDEN,"Current administrator session is unavailable",403);
  return JSON.stringify([actor.id,current.role,(await freshPrivacyScope(req,db)).adult]);
}
async function observedRead<T>(req:FastifyRequest,reply:FastifyReply,db:Db,read:(signal:AbortSignal)=>Promise<T>){
  const controller=new AbortController(),abort=()=>controller.abort(new Error("Collection read disconnected")),close=()=>{if(!reply.raw.writableEnded)abort();};
  req.raw.once("aborted",abort);reply.raw.once("close",close);if(req.raw.aborted || reply.raw.destroyed)abort();
  try{const scope=await readScope(req,db);controller.signal.throwIfAborted();const result=await read(controller.signal);controller.signal.throwIfAborted();if(await readScope(req,db)!==scope)throw new AppError(ErrorCode.FORBIDDEN,"Collection read scope changed",403);controller.signal.throwIfAborted();return result;}
  finally{req.raw.off("aborted",abort);reply.raw.off("close",close);}
}
function writeError(error:unknown):never{
  if(error && typeof error==="object" && "code" in error && ["55P03","40001","40P01","SQLITE_BUSY","SQLITE_BUSY_SNAPSHOT"].includes(String(error.code)))throw new AppError(ErrorCode.CONFLICT,"Collection identity changed concurrently; refresh and review",409);
  throw error;
}
export function registerCollectionCatalogueRoutes(app:FastifyInstance,db:Db,runtime:Runtime){
  const catalogue=new CollectionCatalogue(runtime);
  const detailFor=async(id:string,signal?:AbortSignal)=>{
    const row=await db.selectFrom("media_collections").select(["domain","provider","external_ref","deleted_at"]).where("identity_id","=",id).executeTakeFirst();signal?.throwIfAborted();
    if(!row || row.deleted_at!==null)throw new AppError(ErrorCode.NOT_FOUND,"Collection not found",404);
    if(row.domain!=="movie" || row.provider!=="tmdb" || !row.external_ref)throw new AppError(ErrorCode.VALIDATION_FAILED,"Provider-part review is available for TMDB Movie collections",422);
    return catalogue.detail(row.external_ref,signal);
  };
  const evidenceFor=async(parts:readonly {tmdbId:string}[],signal?:AbortSignal)=>{const evidence:CollectionIdentityEvidence=new Map();for(const part of parts){signal?.throwIfAborted();evidence.set(part.tmdbId,await catalogue.movieIdentity(part.tmdbId,signal));}signal?.throwIfAborted();return evidence;};
  const currentWrite=async(req:FastifyRequest)=>{await readScope(req,db);const mode=await db.selectFrom("app_settings").select("value").where("key","=","runtime.denyAllSideEffects").executeTakeFirst();if(mode?.value!=="0")throw new AppError(ErrorCode.EFFECT_DENIED,"Observe prevents collection changes",503);return requireAdmin(req).id;};
  app.get("/collections/catalogue/search",{schema:{querystring:collectionCatalogueQuerySchema,response:{200:collectionCatalogueSearchSchema},tags:["collections"]}},async(req,reply)=>observedRead(req,reply,db,async signal=>{
    const {q}=collectionCatalogueQuerySchema.parse(req.query),result=await catalogue.search(q,signal);return {...result,results:result.results.map(row=>({...row,posterUrl:searchArtworkUrl(db,row.posterUrl)}))};
  }));
  app.post("/collections/catalogue/add-reviewed",{schema:{body:collectionCatalogueCreateSchema,response:{200:collectionCatalogueCreateReceiptSchema},tags:["collections"]}},async req=>{
    try{const actor=await currentWrite(req),body=collectionCatalogueCreateSchema.parse(req.body),detail=await catalogue.detail(body.tmdbId);return await createReviewedCollection(db,detail,body,actor,currentAdminDatabaseWrite(req,runtime,"collections.catalogue.add"));}catch(error){writeError(error);}
  });
  app.get("/collections/:id/member-review",{schema:{params:idParams,querystring:z.object({offset:z.coerce.number().int().min(0).max(5000).default(0)}).strict(),response:{200:collectionMembersReviewSchema},tags:["collections"]}},async(req,reply)=>observedRead(req,reply,db,async signal=>{
    const {id}=idParams.parse(req.params),{offset}=req.query as {offset:number},detail=await detailFor(id,signal),identities=await evidenceFor(detail.parts.slice(offset,offset+25),signal),result=await reviewCollectionMembers(db,id,detail,identities,offset,signal);
    return {...result,items:result.items.map(row=>({...row,posterUrl:searchArtworkUrl(db,row.posterUrl)}))};
  }));
  app.post("/collections/:id/members/add-reviewed",{schema:{params:idParams,body:collectionMemberApplySchema,response:{200:collectionMemberReceiptSchema},tags:["collections"]}},async req=>{
    try{const actor=await currentWrite(req),{id}=idParams.parse(req.params),body=collectionMemberApplySchema.parse(req.body),detail=await detailFor(id),part=detail.parts.find(row=>row.tmdbId===body.tmdbId);
      if(!part)throw new AppError(ErrorCode.CONFLICT,"The selected provider part changed",409);const identities=await evidenceFor([part]);return await applyCollectionMember(db,runtime.engine,id,detail,identities,body,actor,currentAdminDatabaseWrite(req,runtime,"collections.member.add"));
    }catch(error){writeError(error);}
  });
}
