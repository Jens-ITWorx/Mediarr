import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode, videoLanguageEvidencePageSchema, videoLanguageEvidenceQuerySchema, type VideoLanguageEvidencePage } from "@mediarr/contracts";
import { sql, isPostgresDb, resolveSubtitleProfileId, subtitleAssignmentRef, type Db } from "@mediarr/database";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { evaluateSubtitleCoverage, type SubtitleCoverageArtifact, type LanguageProfile } from "@mediarr/subtitles";
import { effectiveAudioLanguagesBatch } from "./fileLanguageOverride.js";

const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const cursorSchema=z.object({version:z.literal(1),scope:z.string().regex(/^[a-f0-9]{64}$/),item:z.string().uuid(),slot:z.string().max(200),file:z.string().max(200)}).strict();
const requirementSchema=z.object({language:z.string().min(1).max(35),forced:z.enum(["no","also","only"]),hearingImpaired:z.enum(["no","also","only"]),minScore:z.number().finite().optional(),cutoffScore:z.number().finite().optional()});
const profileSchema=z.object({id:z.string(),name:z.string(),requirements:z.array(requirementSchema).max(64),audioExclusions:z.array(z.string().max(35)).max(64),equivalences:z.record(z.string(),z.array(z.string().max(35)).max(64))});
const aliases:Record<string,string>={nld:"nl",dut:"nl",eng:"en",fra:"fr",fre:"fr",deu:"de",ger:"de",spa:"es",ita:"it",jpn:"ja",kor:"ko",zho:"zh",chi:"zh",por:"pt",rus:"ru"};
/** Presentation/evidence only: provider-facing language tags are never rewritten. */
export function normalizeVideoEvidenceLanguage(raw:unknown):string|null {
  if(typeof raw!=="string")return null;const value=raw.trim().toLowerCase().replaceAll("_","-");
  if(!value || ["und","unknown","zxx"].includes(value) || value.length>35 || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(value))return null;
  const [base,...region]=value.split("-");return [aliases[base!]??base!,...region].join("-");
}
function normalizedProfile(profile:LanguageProfile):LanguageProfile {
  const normalize=(value:string)=>normalizeVideoEvidenceLanguage(value)??value.toLowerCase();
  return {...profile,requirements:profile.requirements.map(requirement=>({...requirement,language:normalize(requirement.language)})),audioExclusions:profile.audioExclusions.map(normalize),equivalences:Object.fromEntries(Object.entries(profile.equivalences).map(([key,values])=>[normalize(key),values.map(normalize)]))};
}
interface Target {item_id:string;slot_key:string;quality_profile_id:string|null;file_id:string|null;media_info:string|null;size_bytes:number|string|bigint|null;mtime:string|null}
interface ParsedAnalysis {audio:{language:string;raw:string}[];embedded:SubtitleCoverageArtifact[];audioUnknown:boolean;subtitleUnknown:boolean;analysisUnknown:boolean;stale:boolean}
export function recordedVideoLanguageAnalysis(raw:string|null,mtime:string|null):ParsedAnalysis {
  const unknown=():ParsedAnalysis=>({audio:[],embedded:[],audioUnknown:true,subtitleUnknown:true,analysisUnknown:true,stale:false});
  if(!raw || raw.length>262144)return unknown();
  try{
    const info=JSON.parse(raw) as Record<string,unknown>;
    if(!info || typeof info!=="object" || Array.isArray(info))return unknown();
    const at=typeof info.analyzedAt==="string"?Date.parse(info.analyzedAt):NaN;
    const modified=mtime===null?NaN:/^\d+(?:\.\d+)?$/.test(mtime)?Number(mtime):Date.parse(mtime);
    if(Number.isFinite(at) && Number.isFinite(modified) && modified>at)return {...unknown(),stale:true};
    if(!Number.isFinite(at) || !Array.isArray(info.audio) || !Array.isArray(info.subtitles) || info.audio.length>64 || info.subtitles.length>64)return unknown();
    const result:ParsedAnalysis={audio:[],embedded:[],audioUnknown:false,subtitleUnknown:false,analysisUnknown:false,stale:false};
    for(const stream of info.audio){
      if(!stream || typeof stream!=="object" || Array.isArray(stream)){result.audioUnknown=true;continue;}
      const rawTag=(stream as {language?:unknown}).language,language=normalizeVideoEvidenceLanguage(rawTag);
      if(language && typeof rawTag==="string")result.audio.push({language,raw:rawTag.trim()});else result.audioUnknown=true;
    }
    for(const stream of info.subtitles){
      if(!stream || typeof stream!=="object" || Array.isArray(stream)){result.subtitleUnknown=true;continue;}
      const facts=stream as {language?:unknown;forced?:unknown;hearingImpaired?:unknown},language=normalizeVideoEvidenceLanguage(facts.language);
      if(!language || typeof facts.forced!=="boolean" || typeof facts.hearingImpaired!=="boolean"){result.subtitleUnknown=true;continue;}
      result.embedded.push({language,forced:Number(facts.forced),hearing_impaired:Number(facts.hearingImpaired),score:null,kind:"embedded"});
    }
    return result;
  }catch{return unknown();}
}

type Input={slot?:string;cursor?:string;limit?:number};
/** Read-only followed ownership targets. No inventory sync, discovery, provider or storage calls. */
export async function readVideoLanguageEvidence(db:Db,kind:"movie"|"series",id:string,input:Input={},signal?:AbortSignal,now=new Date()):Promise<VideoLanguageEvidencePage>{
  const parsed=videoLanguageEvidenceQuerySchema.parse(input);signal?.throwIfAborted();
  if(!db.isTransaction){const transaction=db.transaction();return (isPostgresDb(db)?transaction.setIsolationLevel("repeatable read"):transaction).execute(trx=>readVideoLanguageEvidence(trx,kind,id,input,signal,now));}
  const parent=await db.selectFrom(kind==="movie"?"movies":"series").select(["identity_id","monitored","representation_profile_id"]).where("identity_id","=",id).executeTakeFirst();
  if(!parent)throw new AppError(ErrorCode.NOT_FOUND,"Video title not found",404);
  const repository=new RepresentationProfileRepository(db);let profile:Awaited<ReturnType<typeof repository.get>>|null=null,invalidVersion=false;
  try{profile=parent.representation_profile_id?await repository.get(parent.representation_profile_id):await repository.defaultFor(kind);invalidVersion=Boolean(parent.representation_profile_id&&!profile);}catch(error){if(!(error instanceof SyntaxError || error instanceof TypeError))throw error;invalidVersion=true;}
  const profileSlots=profile?.slots??[];
  const explicitSlots=kind==="movie" ? await db.selectFrom("movie_representations as r").innerJoin("movie_editions as e","e.id","r.edition_id").select("r.slot_key").where("e.movie_identity_id","=",id).where("e.id","=",sql<string>`(select chosen.id from movie_editions chosen where chosen.movie_identity_id=${id} order by chosen.is_default desc,chosen.id limit 1)`).distinct().limit(101).execute()
    : await db.selectFrom("episode_representations as r").innerJoin("episodes as e","e.identity_id","r.episode_identity_id").select("r.slot_key").where("e.series_identity_id","=",id).distinct().limit(101).execute();
  const keys=[...new Set([...profileSlots.map(slot=>slot.key),...explicitSlots.map(slot=>slot.slot_key),...(profileSlots.length?[]:["default"])])].sort();
  if(keys.length>100)throw new AppError(ErrorCode.CONFLICT,"Too many video representation slots to summarize",409);
  if(parsed.slot && !keys.includes(parsed.slot))throw new AppError(ErrorCode.NOT_FOUND,"Video representation slot not found",404);
  const wantedKeys=parsed.slot?[parsed.slot]:keys;
  // ST072: the title's own assignment comes first, then the slot profile, then the shared order
  // (domain default → first profile). An invalid domain default is reported as an invalid policy,
  // never replaced by the first profile.
  const item=await resolveSubtitleProfileId(db,{domain:kind,resourceRef:subtitleAssignmentRef(kind,id)}),itemProfileId=item.source==="item"?item.profileId:null;
  const base=itemProfileId?await resolveSubtitleProfileId(db,{domain:kind}):item,baseInvalid=base.source==="domain-invalid";
  const fallback=base.profileId?await db.selectFrom("language_profiles").selectAll().where("id","=",base.profileId).executeTakeFirst():undefined;
  const requestedIds=[...new Set([...(itemProfileId?[itemProfileId]:[]),...profileSlots.flatMap(slot=>slot.lifecycle?.subtitleProfileId?[slot.lifecycle.subtitleProfileId]:[])])];
  const languageRows=requestedIds.length?await db.selectFrom("language_profiles").selectAll().where("id","in",requestedIds).orderBy("id").execute():[];
  const languages=new Map([...languageRows,...(fallback?[fallback]:[])].map(row=>[row.id,row]));
  const scope=hash({kind,id,slot:parsed.slot??null,profile:profile??null,assigned:parent.representation_profile_id,subtitleAssignment:itemProfileId,keys:wantedKeys,languages:[...languages].sort()});
  let cursor:z.infer<typeof cursorSchema>|null=null;
  if(parsed.cursor){try{cursor=cursorSchema.parse(JSON.parse(Buffer.from(parsed.cursor,"base64url").toString("utf8")));}catch{throw new AppError(ErrorCode.VALIDATION_FAILED,"Invalid language evidence cursor",400);}if(cursor.scope!==scope)throw new AppError(ErrorCode.CONFLICT,"The language evidence configuration changed; restart the summary",409);}
  const slotConfig=new Map(profileSlots.map(slot=>[slot.key,slot]));
  const slotRows=sql.join(wantedKeys.map(key=>{const slot=slotConfig.get(key);return sql`select cast(${key} as text) slot_key,cast(${slot ? slot.required===false?0:1 : profileSlots.length===0 && key==="default"?1:0} as integer) required,cast(${slot?.qualityProfileId??null} as text) quality_profile_id`;}),sql` union all `);
  const today=now.toISOString().slice(0,10),afterItem=cursor?sql` and e.identity_id>=${cursor.item}`:sql``;
  const items=kind==="movie"?sql`select p.identity_id item_id,(select chosen.id from movie_editions chosen where chosen.movie_identity_id=p.identity_id order by chosen.is_default desc,chosen.id limit 1) edition_id,cast(null as integer) season_number from movies p where p.identity_id=${id} and p.monitored=1`
    :sql`select e.identity_id item_id,cast(null as text) edition_id,e.season_number from episodes e join series p on p.identity_id=e.series_identity_id where p.identity_id=${id} and p.monitored=1 and e.monitored=1${afterItem} and e.air_date is not null and ((length(e.air_date)<=10 and e.air_date<=${today}) or (length(e.air_date)>10 and e.air_date<=${now.toISOString()})) and not exists(select 1 from seasons sn where sn.series_identity_id=p.identity_id and sn.season_number=e.season_number and sn.monitored=0)`;
  const reps=kind==="movie"?sql`select r.id,i.item_id,r.slot_key,r.monitored,r.quality_profile_id from movie_representations r join items i on i.edition_id=r.edition_id`
    :sql`select r.id,i.item_id,r.slot_key,r.monitored,r.quality_profile_id from episode_representations r join items i on i.item_id=r.episode_identity_id`;
  const mapped=kind==="movie"?sql`select r.item_id,r.slot_key,f.id file_id,f.size_bytes,f.mtime,f.media_info from reps r join movie_representation_files m on m.representation_id=r.id join file_assets f on f.id=m.file_asset_id where f.missing_since is null`
    :sql`select r.item_id,r.slot_key,f.id file_id,f.size_bytes,f.mtime,f.media_info from reps r join episode_representation_files m on m.representation_id=r.id join file_assets f on f.id=m.file_asset_id where f.missing_since is null`;
  const legacy=kind==="movie"?sql`select i.item_id,'default' slot_key,f.id file_id,f.size_bytes,f.mtime,f.media_info from items i join movie_edition_files m on m.edition_id=i.edition_id join file_assets f on f.id=m.file_asset_id where f.missing_since is null and not exists(select 1 from reps r where r.item_id=i.item_id)`
    :sql`select i.item_id,'default' slot_key,f.id file_id,f.size_bytes,f.mtime,f.media_info from items i join episode_file_mappings m on m.episode_identity_id=i.item_id join file_assets f on f.id=m.file_asset_id where f.missing_since is null and not exists(select 1 from reps r where r.item_id=i.item_id)`;
  const gates=kind==="series"?sql` and coalesce((select wish.monitored from series_slot_monitor_intents wish where wish.series_identity_id=${id} and wish.slot_key=b.slot_key),b.required)=1` :sql` and b.required=1`;
  const season=kind==="series"?sql` and coalesce((select gate.monitored from series_slot_season_monitor_intents gate where gate.series_identity_id=${id} and gate.slot_key=b.slot_key and gate.season_number=i.season_number),1)=1`:sql``;
  const after=cursor?sql` and (i.item_id>${cursor.item} or (i.item_id=${cursor.item} and b.slot_key>${cursor.slot}) or (i.item_id=${cursor.item} and b.slot_key=${cursor.slot} and coalesce(f.file_id,'')>${cursor.file}))`:sql``;
  const targets=(await sql<Target>`with items as (${items}),reps as (${reps}),slots as (${slotRows}),current_files as (${mapped} union ${legacy}) select distinct i.item_id,b.slot_key,coalesce(r.quality_profile_id,b.quality_profile_id) quality_profile_id,f.file_id,coalesce(f.file_id,'') file_key,f.size_bytes,f.mtime,case when length(f.media_info)<=262144 then f.media_info else null end media_info from items i cross join slots b left join reps r on r.item_id=i.item_id and r.slot_key=b.slot_key left join current_files f on f.item_id=i.item_id and f.slot_key=b.slot_key where ((r.id is not null and r.monitored=1) or (r.id is null${gates}))${season}${after} order by i.item_id,b.slot_key,file_key limit ${parsed.limit}`.execute(db)).rows;
  signal?.throwIfAborted();
  const files=[...new Map(targets.filter((target):target is Target&{file_id:string}=>target.file_id!==null).map(target=>[target.file_id,{id:target.file_id,media_info:target.media_info,size_bytes:target.size_bytes,mtime:target.mtime}])).values()];
  const corrections=await effectiveAudioLanguagesBatch(db,files),ids=files.map(file=>file.id);
  const external=ids.length?await db.selectFrom("subtitle_artifacts").select(["media_file_asset_id","language","forced","hearing_impaired","score","kind","origin"]).where("media_file_asset_id","in",ids).where("superseded_at","is",null).where("kind","=","external").limit(12801).execute():[];
  if(external.length>12800)throw new AppError(ErrorCode.CONFLICT,"Too many subtitle evidence records to summarize safely",409);
  const qualityDefault=await db.selectFrom("quality_profiles").select(["id","name"]).orderBy("created_at").orderBy("id").executeTakeFirst();
  const qualityIds=[...new Set(targets.flatMap(target=>target.quality_profile_id?[target.quality_profile_id]:[]))];
  const qualityRows=qualityIds.length?await db.selectFrom("quality_profiles").select(["id","name"]).where("id","in",qualityIds).execute():[];
  const qualities=new Map(qualityRows.map(row=>[row.id,row.name]));
  const groups=new Map<string,VideoLanguageEvidencePage["groups"][number]>(),policyCache=new Map<string,LanguageProfile|null>();
  for(const target of targets){
    signal?.throwIfAborted();
    const slot=slotConfig.get(target.slot_key),slotProfileId=itemProfileId??slot?.lifecycle?.subtitleProfileId??null,profileId=slotProfileId??base.profileId,row=profileId?languages.get(profileId):null,defaultInvalid=!slotProfileId&&baseInvalid;
    let policy:LanguageProfile|null=null,state:VideoLanguageEvidencePage["groups"][number]["subtitlePolicy"]["state"]=invalidVersion || (profile && !slot)?"invalid":slot?.lifecycle?.subtitlesEnabled===false?"disabled":row&&!defaultInvalid?"configured":profileId||defaultInvalid?"invalid":"unconfigured";
    if(state==="configured" && row){
      if(!policyCache.has(row.id)){
        try{const configured=profileSchema.parse({id:row.id,name:row.name,requirements:JSON.parse(row.requirements),audioExclusions:JSON.parse(row.audio_exclusions),equivalences:JSON.parse(row.equivalences)}) as LanguageProfile;
          if(configured.requirements.some(requirement=>!normalizeVideoEvidenceLanguage(requirement.language)))throw new Error("Invalid language requirement");
          policyCache.set(row.id,normalizedProfile(configured));
        }catch{policyCache.set(row.id,null);}
      }
      policy=policyCache.get(row.id)??null;if(!policy)state="invalid";
    }
    const qualityId=target.quality_profile_id??qualityDefault?.id??null,qualityProfile=qualityId?{id:qualityId,name:qualities.get(qualityId)??(qualityDefault?.id===qualityId?qualityDefault.name:null)}:null;
    const groupId=hash({slot:target.slot_key,profileId,state,qualityId});
    let group=groups.get(groupId);
    if(!group){group={id:groupId,slot:target.slot_key,qualityProfile,subtitlePolicy:{state,profile:row?{id:row.id,name:row.name}:null},counts:{targets:0,presentMediaTargets:0,missingMediaTargets:0,audioUnknownTargets:0,analysisUnknownTargets:0,staleAnalysisTargets:0},audio:[],requirements:policy?policy.requirements.map(requirement=>({language:requirement.language,forced:requirement.forced,hearingImpaired:requirement.hearingImpaired,presentTargets:0,missingTargets:0,unknownTargets:0,audioExcludedTargets:0,belowCutoffTargets:0})):[]};groups.set(groupId,group);}
    group.counts.targets++;
    if(!target.file_id){group.counts.missingMediaTargets++;for(const requirement of group.requirements)requirement.unknownTargets++;continue;}
    group.counts.presentMediaTargets++;
    const analysis=recordedVideoLanguageAnalysis(target.media_info,target.mtime),correction=corrections.get(target.file_id);
    let audio=analysis.audio;
    if(correction?.override==="live")audio=correction.languages.flatMap(raw=>{const language=normalizeVideoEvidenceLanguage(raw);return language?[{language,raw}]:[];});
    const audioUnknown=correction?.override==="live" ? audio.length!==correction.languages.length : analysis.analysisUnknown || analysis.audioUnknown;
    if(audioUnknown)group.counts.audioUnknownTargets++;if(analysis.analysisUnknown)group.counts.analysisUnknownTargets++;if(analysis.stale)group.counts.staleAnalysisTargets++;
    const tags=new Map<string,Set<string>>();for(const entry of audio){if(!tags.has(entry.language))tags.set(entry.language,new Set());tags.get(entry.language)!.add(entry.raw);}
    for(const [language,rawTags] of tags){let entry=group.audio.find(audio=>audio.language===language);if(!entry){entry={language,rawTags:[],recordedTargets:0};group.audio.push(entry);}entry.recordedTargets++;entry.rawTags=[...new Set([...entry.rawTags,...rawTags])].sort();}
    if(!policy)continue;
    if(analysis.stale){for(const requirement of group.requirements)requirement.unknownTargets++;continue;}
    let externalUnknown=false;const artifacts=[...analysis.embedded];
    for(const artifact of external.filter(artifact=>artifact.media_file_asset_id===target.file_id)){
      const language=normalizeVideoEvidenceLanguage(artifact.language);
      if(!language || ![0,1].includes(artifact.forced) || ![0,1].includes(artifact.hearing_impaired) || (artifact.score!==null && !Number.isFinite(artifact.score))){externalUnknown=true;continue;}
      artifacts.push({...artifact,language});
    }
    const coverage=evaluateSubtitleCoverage(policy,audio.map(entry=>entry.language),artifacts);
    coverage.forEach((coverage,index)=>{const result=group!.requirements[index]!;
      if(coverage.state==="present" || coverage.state==="below_cutoff"){result.presentTargets++;if(coverage.state==="below_cutoff")result.belowCutoffTargets++;}
      else if(coverage.state==="audio_excluded")result.audioExcludedTargets++;
      else if(analysis.subtitleUnknown || analysis.analysisUnknown || audioUnknown || externalUnknown)result.unknownTargets++;
      else result.missingTargets++;
    });
  }
  const last=targets.at(-1),complete=targets.length<parsed.limit;
  const nextCursor=complete?null:last?Buffer.from(JSON.stringify({version:1,scope,item:last.item_id,slot:last.slot_key,file:last.file_id??""})).toString("base64url"):null;
  return videoLanguageEvidencePageSchema.parse({kind,id,slot:parsed.slot??null,cursor:parsed.cursor??null,nextCursor,complete,scannedTargets:targets.length,versionProfile:parent.representation_profile_id?{id:parent.representation_profile_id,name:profile?.name??null}:profile?{id:profile.id,name:profile.name}:null,groups:[...groups.values()]});
}
