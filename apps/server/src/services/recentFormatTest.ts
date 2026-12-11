import { createHash } from "node:crypto";
import { AppError,ErrorCode,recentFormatTestRequestSchema,recentFormatTestResponseSchema,type RecentFormatTestResponse } from "@mediarr/contracts";
import { isPostgresDb,sql,type Db } from "@mediarr/database";
import { evaluateFormat,parseRelease,validateCustomFormatSpec,type CustomFormatSpec,type ParsedRelease } from "@mediarr/release-engine";
import { hideAdultRef,hidePrivateCorrelation } from "./adultScope.js";
const domains=["movie","series","anime","music","book","audiobook","comic","adult","other"];
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Input=ReturnType<typeof recentFormatTestRequestSchema.parse>;
type Observation={snapshot_id:string;ordinal:number|string;title:string|null;group_key:string|null;size_text:string|null;size_kind:string|null};
type Example=RecentFormatTestResponse["examples"]["matched"][number];
export async function assertRecentFormatVersion(db:Db,input:Pick<Input,"formatId"|"formatUpdatedAt">){
  if(input.formatId===null)return;
  const current=await db.selectFrom("custom_formats").select("updated_at").where("id","=",input.formatId).executeTakeFirst();
  if(!current || current.updated_at!==input.formatUpdatedAt)throw new AppError(ErrorCode.CONFLICT,"The saved format changed; reload its base before testing this draft",409);
}
/** Completeness only: legacy engine booleans (including negate) remain untouched and exposed. */
function missingLegacyFacts(spec:CustomFormatSpec,parsed:ParsedRelease,size:number|null){return spec.conditions.some(condition=>{
  switch(condition.type){case "size":return size===null;case "year":return parsed.year===null;case "source":return parsed.quality.source==="unknown";case "resolution":return parsed.quality.resolution===null;case "releaseGroup":return parsed.releaseGroup===null;case "videoCodec":return parsed.videoCodec===null;case "audioCodec":return parsed.audioCodecs.length===0;case "language":return parsed.languages.length===0;case "edition":return parsed.editions.length===0;case "hdr":return parsed.hdr.length===0;default:return false;}
});}
/** Two bounded SQL projections; never transfer stored inputs/policy/candidate JSON blobs. */
export async function testRecentFormat(db:Db,input:unknown,scope:{adult:boolean},signal?:AbortSignal):Promise<RecentFormatTestResponse>{
  const body=recentFormatTestRequestSchema.parse(input);let spec:CustomFormatSpec;
  try{spec=validateCustomFormatSpec(body.spec);}catch(error){throw new AppError(ErrorCode.VALIDATION_FAILED,error instanceof Error?error.message:"Invalid format draft",400);}
  if(body.mediaDomains!==null && (!body.mediaDomains.length || body.mediaDomains.some(domain=>!domains.includes(domain))))throw new AppError(ErrorCode.VALIDATION_FAILED,"Custom format has an invalid media scope",400);
  signal?.throwIfAborted();if(!db.isTransaction){const result=await (isPostgresDb(db)?db.transaction().setIsolationLevel("repeatable read"):db.transaction()).execute(trx=>testRecentFormat(trx,body,scope,signal));signal?.throwIfAborted();await assertRecentFormatVersion(db,body);signal?.throwIfAborted();return result;}
  await assertRecentFormatVersion(db,body);signal?.throwIfAborted();
  const pg=isPostgresDb(db),domain=pg?sql<string|null>`case when pg_input_is_valid(ds.inputs,'jsonb') then cast(ds.inputs as jsonb)->'target'->>'domain' else null end`
    :sql<string|null>`case when json_valid(ds.inputs) then json_extract(ds.inputs,'$.target.domain') else null end`;
  const readable=pg?sql<boolean>`case when pg_input_is_valid(ds.candidates,'jsonb') then jsonb_typeof(cast(ds.candidates as jsonb))='array' else false end`
    :sql<boolean>`case when json_valid(ds.candidates) then json_type(ds.candidates)='array' else 0 end`;
  const visible=scope.adult?sql<boolean>`1=1`:sql<boolean>`${hideAdultRef("sm.resource_ref")} and ${hidePrivateCorrelation("sm.correlation_id")} and sm.domain in (${sql.join(domains.filter(domain=>domain!=="adult"))})`;
  let snapshots:{id:string;decided_at:string;domain:string|null;readable:boolean|number}[];
  try{
    snapshots=(await sql<{id:string;decided_at:string;domain:string|null;readable:boolean|number}>`with recent_ids as materialized (
      select id from decision_snapshots order by decided_at desc,id desc limit 500
    ), recent_metadata as materialized (
      select ds.id,ds.decided_at,ds.resource_ref,ds.correlation_id,
      case when ds.id in(select id from recent_ids) then ${domain} else null end domain,
      case when ds.id in(select id from recent_ids) then ${readable} else false end readable
      from recent_ids ri join decision_snapshots ds on ds.id=ri.id
    ) select sm.id,sm.decided_at,sm.domain,sm.readable from recent_metadata sm where ${visible} order by sm.decided_at desc,sm.id desc`.execute(db)).rows;
  }catch{throw new AppError(ErrorCode.CONFLICT,"Recorded release history cannot be read safely; inspect its stored decision data",409);}
  signal?.throwIfAborted();const ids=snapshots.filter(row=>row.readable===true || row.readable===1).map(row=>row.id),unreadableSnapshots=snapshots.length-ids.length;
  let observations:Observation[]=[];
  if(ids.length){try{
    observations=pg?(await sql<Observation>`select ds.id snapshot_id,c.ordinality ordinal,
      case when jsonb_typeof(c.value->'title')='string' then substr(c.value->>'title',1,4097) else null end title,
      case when jsonb_typeof(c.value->'groupKey')='string' then substr(c.value->>'groupKey',1,1025) else null end group_key,
      substr(c.value->>'sizeBytes',1,65) size_text,jsonb_typeof(c.value->'sizeBytes') size_kind
      from decision_snapshots ds cross join lateral jsonb_array_elements(case when ds.id in (${sql.join(ids)}) then cast(ds.candidates as jsonb) else '[]'::jsonb end) with ordinality c(value,ordinality)
      where ds.id in (${sql.join(ids)}) order by ds.decided_at desc,ds.id desc,c.ordinality limit 500`.execute(db)).rows
      :(await sql<Observation>`select ds.id snapshot_id,c.key ordinal,
      case when c.type='object' then case when json_type(c.value,'$.title')='text' then substr(json_extract(c.value,'$.title'),1,4097) else null end else null end title,
      case when c.type='object' then case when json_type(c.value,'$.groupKey')='text' then substr(json_extract(c.value,'$.groupKey'),1,1025) else null end else null end group_key,
      case when c.type='object' then substr(cast(json_extract(c.value,'$.sizeBytes') as text),1,65) else null end size_text,
      case when c.type='object' then json_type(c.value,'$.sizeBytes') else null end size_kind
      from decision_snapshots ds join json_each(case when ds.id in (${sql.join(ids)}) then ds.candidates else '[]' end) c
      where ds.id in (${sql.join(ids)}) order by ds.decided_at desc,ds.id desc,cast(c.key as integer) limit 500`.execute(db)).rows;
  }catch{throw new AppError(ErrorCode.CONFLICT,"Recorded release candidates cannot be read safely; inspect their stored decision data",409);}}
  signal?.throwIfAborted();
  const counts={observationsScanned:observations.length,uniqueCandidates:0,duplicateObservations:0,matched:0,notMatched:0,unknown:0,invalid:0,outOfScope:0,evaluated:0,canonicalMatched:0,canonicalNotMatched:0,insufficientHistory:observations.length<500};
  const examples:RecentFormatTestResponse["examples"]={matched:[],notMatched:[],unknown:[],invalid:[]},seen=new Set<string>();let legacyMissingFacts=false;
  const add=(bucket:keyof typeof examples,sample:Example|null)=>{counts[bucket]++;if(sample && examples[bucket].length<5)examples[bucket].push(sample);};
  for(let index=0;index<observations.length;index++){
    if(index%25===0)await new Promise<void>(resolve=>setImmediate(resolve));signal?.throwIfAborted();
    const row=observations[index]!,snapshot=snapshots.find(snapshot=>snapshot.id===row.snapshot_id)!,recordedDomain=domains.includes(snapshot.domain??"")?snapshot.domain:null,title=row.title;
    const numeric=row.size_text===null?null:Number(row.size_text),size=(row.size_kind==="number" || row.size_kind==="integer" || row.size_kind==="real") && numeric!==null && Number.isFinite(numeric) && numeric>=0 && row.size_text!.length<=64?numeric:null;
    const dedup=row.group_key && row.group_key.length<=1024 && title && title.length<=4096?digest([row.group_key,title,size,recordedDomain]):null;
    if(dedup && seen.has(dedup)){counts.duplicateObservations++;continue;}if(dedup)seen.add(dedup);counts.uniqueCandidates++;
    const at=Date.parse(snapshot.decided_at),usable=typeof title==="string" && title.trim().length>0 && title.length<=4096 && Number.isFinite(at) && new Date(at).toISOString()===snapshot.decided_at;
    const base=usable?{id:dedup??digest([row.snapshot_id,row.ordinal]),title:title.slice(0,500),titleTruncated:title.length>500,recordedAt:snapshot.decided_at,domain:recordedDomain,sizeBytes:size}:null;
    if(!usable){add("unknown",null);continue;}
    if(body.mediaDomains!==null && recordedDomain===null){add("unknown",{...base!,canonicalMatched:null,canonicalValid:null,evidenceComplete:false,unknownReason:"missing_domain"});continue;}
    if(body.mediaDomains!==null && !body.mediaDomains.includes(recordedDomain!)){counts.outOfScope++;continue;}
    try{
      const parsed=parseRelease(title!),evaluation=evaluateFormat(spec,parsed,title!,size);counts.evaluated++;
      if(!evaluation.valid){add("invalid",{...base!,canonicalMatched:evaluation.matched,canonicalValid:false,evidenceComplete:false,unknownReason:null});continue;}
      if(evaluation.matched)counts.canonicalMatched++;else counts.canonicalNotMatched++;
      const legacy=spec.version!==2 && missingLegacyFacts(spec,parsed,size);legacyMissingFacts ||= legacy;
      const unknown=legacy || evaluation.tree?.status==="unknown-evidence";
      add(unknown?"unknown":evaluation.matched?"matched":"notMatched",{...base!,canonicalMatched:evaluation.matched,canonicalValid:true,evidenceComplete:!unknown,unknownReason:unknown?"missing_condition_facts":null});
    }catch{add("unknown",{...base!,canonicalMatched:null,canonicalValid:null,evidenceComplete:false,unknownReason:"invalid_record"});}
  }
  signal?.throwIfAborted();return recentFormatTestResponseSchema.parse({...body,spec,draftHash:digest({formatId:body.formatId,formatUpdatedAt:body.formatUpdatedAt,spec,mediaDomains:body.mediaDomains}),counts,provenance:{source:"decision_snapshots",selectionScope:"recent-snapshot-window-current-access",unreadableSnapshots,evidenceScope:"recorded-title-and-size-reparsed",canonicalSpecVersion:spec.version===2?"v2":"legacy",legacyMissingFacts,snapshotLimit:500,snapshotsExamined:snapshots.length,historyComplete:scope.adult && observations.length<500 && snapshots.length<500 && unreadableSnapshots===0},examples});
}
