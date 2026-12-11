import { createHash } from "node:crypto";
import { beginConfigRestorePoint } from "./configRestorePoints.js";
import { AppError,ErrorCode,formatScoreMatrixApplySchema,formatScoreMatrixSnapshotSchema,formatScoreMatrixReceiptSchema,type FormatScoreMatrixSnapshot } from "@mediarr/contracts";
import { isPostgresDb,sql,type Db,type Selectable,type QualityProfilesTable } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { lockCustomFormats } from "@mediarr/release-engine";
import { nextProfileScoreRevision,validateCanonicalProfileScores } from "./profileScoreWrite.js";
type ProfileRow=Selectable<QualityProfilesTable>;
const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail:(message:string)=>never=(message)=>{throw new AppError(ErrorCode.CONFLICT,message,409);};
function scoreMap(raw:string){
  try{const value:unknown=JSON.parse(raw);if(!value || typeof value!=="object" || Array.isArray(value))throw Error("map");const scores=value as Record<string,unknown>;return {scores,invalidMap:false,invalidWeights:Object.values(scores).some(value=>typeof value!=="number" || !Number.isFinite(value))};}
  catch{return {scores:{} as Record<string,unknown>,invalidMap:true,invalidWeights:true};}
}
function total(scores:Record<string,unknown>):number|null{let sum=0;for(const score of Object.values(scores)){if(typeof score!=="number" || !Number.isFinite(score))return null;sum+=score;}return Number.isFinite(sum)?sum:null;}
function semantic(scores:Record<string,unknown>){return JSON.stringify(Object.entries(scores).filter(([,score])=>score!==0).sort(([a],[b])=>a<b?-1:a>b?1:0));}
async function loadContext(db:Db,ids:string[],signal?:AbortSignal,lock=false){
  signal?.throwIfAborted();let query=db.selectFrom("quality_profiles").selectAll().where("id","in",ids).orderBy("id");if(lock && isPostgresDb(db))query=query.forUpdate().noWait();
  const rows=await query.execute();signal?.throwIfAborted();if(rows.length!==ids.length)fail("A selected profile is unavailable; reload the matrix");
  const archiveKeys=ids.map(id=>`policy.profile.archived:${id}`),archives=await db.selectFrom("app_settings").select(["key","value"]).where("key","in",archiveKeys).execute();signal?.throwIfAborted();
  const first=await db.selectFrom("quality_profiles").select("created_at").orderBy("created_at").executeTakeFirstOrThrow();signal?.throwIfAborted();
  const profiles=ids.map(id=>{const row=rows.find(row=>row.id===id)!,archivedAt=archives.find(archive=>archive.key===`policy.profile.archived:${id}`)?.value??null,isDefault=row.created_at===first.created_at;return {row,archivedAt,isDefault,parsed:scoreMap(row.format_scores),revision:hash({row,archivedAt,isDefault})};});
  const missing=new Set(profiles.flatMap(profile=>Object.keys(profile.parsed.scores))),digest=createHash("sha256").update("format-score-catalog-v1\n");let after:string|null=null,registeredCount=0;
  while(true){
    signal?.throwIfAborted();let page=db.selectFrom("custom_formats").selectAll().orderBy("id").limit(256);if(after!==null)page=page.where("id",">",after);
    const formats=await page.execute();signal?.throwIfAborted();for(const format of formats){digest.update(JSON.stringify(format)).update("\n");missing.delete(format.id);registeredCount++;}
    if(formats.length<256)break;after=formats.at(-1)!.id;
  }
  return {profiles,missing,catalogRevision:digest.digest("hex"),registeredCount};
}
/** A stable read snapshot. All registered/missing rows remain reachable; only a page is transferred. */
export async function readFormatScoreMatrix(db:Db,input:{profileIds:string[];offset:number;limit:number;expectedCatalogRevision?:string},signal?:AbortSignal):Promise<FormatScoreMatrixSnapshot>{
  if(input.profileIds.length<1 || input.profileIds.length>5 || new Set(input.profileIds).size!==input.profileIds.length || !Number.isSafeInteger(input.offset) || input.offset<0 || !Number.isInteger(input.limit) || input.limit<1 || input.limit>100)throw new AppError(ErrorCode.VALIDATION_FAILED,"Select up to five profiles and a bounded matrix page",400);
  signal?.throwIfAborted();if(!db.isTransaction)return (isPostgresDb(db)?db.transaction().setIsolationLevel("repeatable read"):db.transaction()).execute(trx=>readFormatScoreMatrix(trx,input,signal));
  const context=await loadContext(db,input.profileIds,signal);if(input.expectedCatalogRevision!==undefined && context.catalogRevision!==input.expectedCatalogRevision)fail("The format catalogue changed; review the matrix again");
  const missing=JSON.stringify([...context.missing]);
  const absent=isPostgresDb(db)?sql`select a.value id,cast(null as text) name,'missing' kind,cast(null as text) updated_at from jsonb_array_elements_text(cast(${missing} as jsonb)) a(value)`
    :sql`select a.value id,cast(null as text) name,'missing' kind,cast(null as text) updated_at from json_each(${missing}) a`;
  const rows=(await sql<{id:string;name:string|null;kind:"registered"|"missing";updated_at:string|null}>`select * from (select id,name,'registered' kind,updated_at from custom_formats union all ${absent}) matrix_rows order by id limit ${input.limit} offset ${input.offset}`.execute(db)).rows;signal?.throwIfAborted();
  const count=context.registeredCount+context.missing.size;
  return formatScoreMatrixSnapshotSchema.parse({scope:"configured-format-weights",catalogRevision:context.catalogRevision,rows:rows.map(row=>({id:row.id,name:row.name,kind:row.kind,updatedAt:row.updated_at})),paging:{offset:input.offset,limit:input.limit,total:count,hasMore:input.offset+rows.length<count},profiles:context.profiles.map(({row,parsed,revision,archivedAt,isDefault})=>({id:row.id,name:row.name,updatedAt:row.updated_at,revision,archivedAt,isDefault,
    cells:rows.map(format=>{const present=Object.hasOwn(parsed.scores,format.id),score=parsed.scores[format.id];return {formatId:format.id,present:parsed.invalidMap?null:present,score:parsed.invalidMap?null:present?(typeof score==="number" && Number.isFinite(score)?score:null):0};}),
    configuredTotal:parsed.invalidMap?null:total(parsed.scores),invalidWeights:parsed.invalidWeights,invalidFormatIds:rows.filter(format=>format.kind==="missing" && Object.hasOwn(parsed.scores,format.id)).map(format=>format.id),invalidFormatCount:parsed.invalidMap?null:Object.keys(parsed.scores).filter(id=>context.missing.has(id)).length,
  }))});
}
/** All reviewed columns commit or roll back together; no profile fields outside scores/version change. */
export async function applyFormatScoreMatrix(db:Db,input:unknown,actorId:string,authorize:(trx:Db,audio:boolean)=>Promise<void>){
  const body=formatScoreMatrixApplySchema.parse(input),requestDigest=hash(body),correlationId=`format-score-matrix:${body.operationId}`;
  return db.transaction().execute(async trx=>{
    await lockCustomFormats(trx);await authorize(trx,false);
    const previous=await trx.selectFrom("events").select("payload").where("type","=","policy.format-score-matrix.applied").where("correlation_id","=",correlationId).where("resource_ref","=","policy:format-score-matrix").limit(2).execute();
    if(previous.length){try{const recorded=JSON.parse(previous[0]!.payload??"null") as {actorId?:unknown;requestDigest?:unknown;receipt?:unknown},receipt=formatScoreMatrixReceiptSchema.parse(recorded.receipt);if(previous.length!==1 || recorded.actorId!==actorId || recorded.requestDigest!==requestDigest || receipt.operationId!==body.operationId || receipt.catalogRevision!==body.expectedCatalogRevision || receipt.profiles.length!==body.profiles.length || receipt.profiles.some((profile,index)=>profile.id!==body.profiles[index]!.id || profile.reviewedRevision!==body.profiles[index]!.expectedRevision || profile.reviewedUpdatedAt!==body.profiles[index]!.expectedUpdatedAt || JSON.stringify(profile.appliedCells)!==JSON.stringify(body.profiles[index]!.cells)))fail("Matrix operation has different recorded input");await authorize(trx,false);return receipt;}catch(error){if(error instanceof AppError)throw error;fail("Matrix operation receipt is unavailable");}}
    const context=await loadContext(trx,body.profiles.map(profile=>profile.id),undefined,true),audio=context.profiles.some(profile=>profile.row.audio_policy!==null);await authorize(trx,audio);
    if(context.catalogRevision!==body.expectedCatalogRevision)fail("The format catalogue changed; review it again");
    const numericIds=[...new Set(body.profiles.flatMap(profile=>profile.cells.filter(cell=>cell.score!==null).map(cell=>cell.formatId)))],registeredChanges=new Set(numericIds.length?(await trx.selectFrom("custom_formats").select("id").where("id","in",numericIds).execute()).map(row=>row.id):[]);
    const pending:{row:ProfileRow;archivedAt:string|null;isDefault:boolean;revision:string;scores:Record<string,number>;changed:boolean;patch:typeof body.profiles[number]}[]=[];
    for(const patch of body.profiles){
      const current=context.profiles.find(profile=>profile.row.id===patch.id)!;
      if(current.row.updated_at!==patch.expectedUpdatedAt || current.revision!==patch.expectedRevision)fail("A selected profile changed; no matrix changes were saved");
      if(current.parsed.invalidMap)fail("A stored score map is malformed; no safe sparse update can preserve its unknown keys");
      const scores={...current.parsed.scores};let removed=false;
      for(const cell of patch.cells){
        if(cell.score===null){if(!context.missing.has(cell.formatId) || !Object.hasOwn(scores,cell.formatId))fail("Only an existing missing-format weight can be explicitly removed");delete scores[cell.formatId];removed=true;}
        else{if(!registeredChanges.has(cell.formatId))fail("Missing formats cannot receive new scores");Object.defineProperty(scores,cell.formatId,{value:cell.score,writable:true,enumerable:true,configurable:true});}
      }
      // The full streamed catalogue already classified all stored keys; numeric additions were
      // batch-checked above. No per-cell SQL calls or unbounded catalogue array are needed.
      const known=new Set(Object.keys(scores).filter(id=>!context.missing.has(id)));
      const valid=await validateCanonicalProfileScores(trx,scores,known),changed=removed || semantic(current.parsed.scores)!==semantic(valid);pending.push({...current,scores:valid,changed,patch});
    }
    const finishPoint=await beginConfigRestorePoint(trx,{operation:"policy.format-score-matrix.applied",selection:[{table:"quality_profiles",ids:pending.map(item=>item.row.id)}]});
    const profiles=[];
    for(const item of pending){
      const updatedAt=item.changed?nextProfileScoreRevision(item.row.updated_at):item.row.updated_at,formatScores=item.changed?JSON.stringify(item.scores):item.row.format_scores;
      if(item.changed){const result=await trx.updateTable("quality_profiles").set({format_scores:formatScores,updated_at:updatedAt}).where("id","=",item.row.id).where("updated_at","=",item.patch.expectedUpdatedAt).executeTakeFirst();if(Number(result.numUpdatedRows)!==1)fail("A selected profile changed; no matrix changes were saved");}
      profiles.push({id:item.row.id,reviewedUpdatedAt:item.patch.expectedUpdatedAt,reviewedRevision:item.patch.expectedRevision,updatedAt,revision:hash({row:{...item.row,format_scores:formatScores,updated_at:updatedAt},archivedAt:item.archivedAt,isDefault:item.isDefault}),changed:item.changed,configuredTotal:total(item.scores),appliedCells:item.patch.cells});
    }
    await finishPoint();await authorize(trx,audio);const receipt=formatScoreMatrixReceiptSchema.parse({operationId:body.operationId,catalogRevision:context.catalogRevision,profiles});await new EventLog(trx).append("policy.format-score-matrix.applied",{correlationId,resourceRef:"policy:format-score-matrix",payload:{actorId,requestDigest,receipt}});return receipt;
  });
}
