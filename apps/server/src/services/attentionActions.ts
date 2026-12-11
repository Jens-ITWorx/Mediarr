import { z } from "zod";
import { createHash,randomUUID } from "node:crypto";
import { AppError,ErrorCode,attentionIncidentSchema,attentionActionRequestSchema,attentionActionReceiptSchema,safeAttentionOpenHref,type AttentionIncident } from "@mediarr/contracts";
import { isPostgresDb,nowIso,sql,type Db,type Selectable,type AttentionIncidentsTable } from "@mediarr/database";
import { EventLog,registerPrivacyCorrelation } from "@mediarr/jobs";
import { sanitizeForEgress } from "@mediarr/networking";
import type { FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { ADULT_REF_PREFIX,adultNotFound,freshPrivacyScope } from "./adultScope.js";
import { currentAdminDatabaseWrite } from "./currentAdminDatabaseWrite.js";
import { explanationFor,readIncidentExplanation } from "./incidentExplanations.js";
import type { Runtime } from "./runtime.js";

type Row=Selectable<AttentionIncidentsTable>;
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const safeAttentionHref=safeAttentionOpenHref;
/** Privacy guard hint only; durable jobs/events retain their exact attention resource identity. */
export function attentionPrivacyGuardRef(id:string,privacyScope:string|null):string|undefined{return privacyScope?`${ADULT_REF_PREFIX}attention:${id}`:undefined;}
function advertised(raw:string):string[]{try{const values=JSON.parse(raw) as unknown;return Array.isArray(values)?values.filter((value):value is string=>typeof value==="string").slice(0,50):[];}catch{return [];}}
export function attentionRevision(row:Row):string{return digest({id:row.id,fingerprint:row.fingerprint,state:row.state,actions:row.actions,lastSeen:row.last_seen_at,occurrences:row.occurrences,updatedAt:row.updated_at,privacy:row.privacy_scope});}
export function projectAttentionIncident(row:Row):AttentionIncident {
  const actions=advertised(row.actions).filter(action=>["retest","resolve","snooze"].includes(action) || (action.startsWith("open:") && safeAttentionHref(action.slice(5))!==null));
  const nextSteps:AttentionIncident["nextSteps"]=row.state==="resolved"?[]:actions.flatMap<AttentionIncident["nextSteps"][number]>(action=>{
    if(action.startsWith("open:")){const href=safeAttentionHref(action.slice(5));return href?[{kind:"open" as const,href,label:"open_related" as const}]:[];}
    if(action==="retest")return [{kind:"action" as const,action:"retest" as const,label:"recheck" as const}];
    if(action==="resolve")return [{kind:"action" as const,action:"resolve" as const,label:"resolve" as const}];
    if(action==="snooze")return [{kind:"action" as const,action:"snooze" as const,label:"snooze" as const}];return [];
  });
  return attentionIncidentSchema.parse(sanitizeForEgress({id:row.id,revision:attentionRevision(row),kind:row.kind,severity:row.severity,title:row.title,detail:row.detail,source:row.source,occurrences:row.occurrences,first_seen_at:row.first_seen_at,last_seen_at:row.last_seen_at,state:row.state,snoozed_until:row.snoozed_until,resolved_at:row.resolved_at,actions,nextSteps,explanation:readIncidentExplanation(row.explanation)??explanationFor(row.kind,undefined)??null}).value);
}
/** A reviewed metadata action and its receipt/job commit together; no network calls under locks. */
export async function performAttentionAction(db:Db,runtime:Runtime,req:FastifyRequest,id:string,input:unknown){
  const body=attentionActionRequestSchema.parse(input);return executeAttentionAction(db,runtime,req,id,body,false);
}
/** Compatibility: explicit manual metadata close/snooze retain their legacy body, never imply a repair. */
export async function performLegacyAttentionMetadataAction(db:Db,runtime:Runtime,req:FastifyRequest,id:string,action:"resolve"|"snooze",input:unknown){
  const validation=z.object({expectedRevision:z.string().regex(/^[a-f0-9]{64}$/).optional(),operationId:z.string().uuid().optional(),hours:z.number().positive().optional()}).safeParse(input??{});
  if(!validation.success)throw new AppError(ErrorCode.VALIDATION_FAILED,"Invalid attention metadata action",400);
  const parsed=validation.data;
  if(action==="snooze" && !Number.isFinite(new Date(Date.now()+(parsed.hours??24)*3600000).getTime()))throw new AppError(ErrorCode.VALIDATION_FAILED,"Invalid snooze duration",400);
  return executeAttentionAction(db,runtime,req,id,{action,operationId:parsed.operationId??randomUUID(),...(parsed.expectedRevision?{expectedRevision:parsed.expectedRevision}:{}),...(action==="snooze"?{hours:parsed.hours??24}:{})},true);
}
async function executeAttentionAction(db:Db,runtime:Runtime,req:FastifyRequest,id:string,body:{action:"retest"|"resolve"|"snooze";operationId:string;expectedRevision?:string;hours?:number|undefined},legacy:boolean){
  const actor=requireAdmin(req),initial=await db.selectFrom("attention_incidents").select("privacy_scope").where("id","=",id).executeTakeFirst();
  if(!initial)throw new AppError(ErrorCode.NOT_FOUND,"Incident not found",404);
  if(initial.privacy_scope && !(await freshPrivacyScope(req,db)).adult)throw adultNotFound();
  const operation="operations.attention.action",authorize=currentAdminDatabaseWrite(req,runtime,operation,attentionPrivacyGuardRef(id,initial.privacy_scope));
  return db.transaction().execute(async trx=>{
    await authorize(trx);
    if(!isPostgresDb(trx))await trx.updateTable("attention_incidents").set({updated_at:sql<string>`updated_at`}).where("id","=",id).execute();
    let query=trx.selectFrom("attention_incidents").selectAll().where("id","=",id);if(isPostgresDb(trx))query=query.forUpdate().noWait();
    const row=await query.executeTakeFirst();if(!row)throw new AppError(ErrorCode.NOT_FOUND,"Incident not found",404);
    if(row.privacy_scope){await currentAdminDatabaseWrite(req,runtime,operation,attentionPrivacyGuardRef(id,row.privacy_scope))(trx);if(!(await freshPrivacyScope(req,trx)).adult)throw adultNotFound();}
    const correlationId=`attention-action:${id}:${body.operationId}`,requestDigest=digest({...body,hours:body.action==="snooze"?body.hours??24:null});
    const previous=await trx.selectFrom("events").select("payload").where("type","=","attention.action.executed").where("resource_ref","=",`attention:${id}`).where("correlation_id","=",correlationId).limit(2).execute();
    if(previous.length){
      try{const value=JSON.parse(previous[0]!.payload??"null") as {actorId?:unknown;requestDigest?:unknown;receipt?:unknown};
        if(previous.length!==1 || value.actorId!==actor.id || value.requestDigest!==requestDigest)throw new Error("mismatch");const receipt=attentionActionReceiptSchema.parse(value.receipt);if(receipt.incidentId!==id || receipt.operationId!==body.operationId || receipt.action!==body.action)throw new Error("receipt mismatch");return receipt;
      }catch{throw new AppError(ErrorCode.CONFLICT,"This operation identity has different recorded input",409);}
    }
    if((row.state==="resolved" && !(legacy && body.action==="resolve")) || (body.expectedRevision!==undefined && attentionRevision(row)!==body.expectedRevision))throw new AppError(ErrorCode.CONFLICT,"The incident changed; refresh and review it again",409);
    if(body.action==="retest" && !advertised(row.actions).includes(body.action))throw new AppError(ErrorCode.FORBIDDEN,"This incident does not advertise that action",403);
    if(row.privacy_scope)await registerPrivacyCorrelation(trx,correlationId,"adult");
    let jobId:string|null=null;
    if(body.action==="retest")jobId=(await runtime.engine.enqueueInTransaction(trx,"operations.sweep",{},{correlationId,resourceRef:`attention:${id}`,idempotencyKey:`attention-retest:${id}:${body.operationId}`})).id;
    else if(body.action==="resolve"){const at=nowIso();await trx.updateTable("attention_incidents").set({state:"resolved",resolved_at:at,snoozed_until:null,updated_at:at}).where("id","=",id).where("state","in",["open","snoozed"]).execute();}
    else {const at=nowIso();await trx.updateTable("attention_incidents").set({state:"snoozed",snoozed_until:new Date(Date.now()+(body.hours??24)*3600000).toISOString(),updated_at:at}).where("id","=",id).execute();}
    const receipt=attentionActionReceiptSchema.parse({incidentId:id,operationId:body.operationId,action:body.action,outcome:body.action==="retest"?"queued":body.action==="resolve"?"resolved":"snoozed",jobId});
    await new EventLog(trx).append("attention.action.executed",{correlationId,resourceRef:`attention:${id}`,payload:{actorId:actor.id,requestDigest,receipt}});
    return receipt;
  }).catch((error:unknown)=>{
    if(error && typeof error==="object" && "code" in error && ["55P03","40P01","40001","SQLITE_BUSY","SQLITE_BUSY_SNAPSHOT"].includes(String(error.code)))throw new AppError(ErrorCode.CONFLICT,"The incident changed concurrently; refresh it",409);
    throw error;
  });
}
