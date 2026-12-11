import {createHash} from "node:crypto";
import {z} from "zod";
import {sql,type Db,type MusicPlayCountBindingsTable,type MusicPlayCountObservationsTable} from "@mediarr/database";
import type {RegisteredRoot} from "@mediarr/storage";
import {musicCountDatabaseSources} from "./musicPlayCountDatabase.js";
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value??null)).digest("hex");
const cacheEvidence=z.object({version:z.literal(1),kind:z.enum(["reported","navidrome-0.64.2-zero","unknown"]),counterKey:z.string().regex(/^[a-f0-9]{64}$/).nullable()}).strict();
const MAX_OBSERVATION_AGE=24*60*60*1000;
export interface MusicObservationEntry{trackId:string;fileAssetId:string|null;reasonCode:string|null}
/** Shared indexed projection of dated source-bound observations. It grants no file or remote effects. */
export async function projectMusicPlayCountObservations<T extends MusicObservationEntry>(db:Db,integrationId:string,config:{revision:string;userId:string},entries:readonly T[],roots:()=>RegisteredRoot[],selectedRoots:RegisteredRoot[]=roots()){
 const ids=[...new Set(entries.flatMap(entry=>entry.fileAssetId?[entry.fileAssetId]:[]))];
 const snapshots=await musicCountDatabaseSources(db,ids,selectedRoots),bindings=new Map<string,MusicPlayCountBindingsTable>(),observations=new Map<string,MusicPlayCountObservationsTable>();
 for(let i=0;i<ids.length;i+=400){const batch=ids.slice(i,i+400);const[current,saved]=await Promise.all([db.selectFrom("music_play_count_bindings").selectAll().where("integration_id","=",integrationId).where("file_asset_id","in",batch).execute(),db.selectFrom("music_play_count_observations").selectAll().where("integration_id","=",integrationId).where("file_asset_id","in",batch).where(sql<boolean>`length(count_evidence)<=1024 and length(observed_at)<=64 and length(coalesce(last_played_at,''))<=64`).execute()]);for(const row of current)bindings.set(row.file_asset_id,row);for(const row of saved)observations.set(row.file_asset_id,row);}
 const counterKeys=new Map<string,string[]>(),now=Date.now();
 const rows=entries.map(entry=>{
  const fileId=entry.fileAssetId,stored=fileId?bindings.get(fileId):null,observation=fileId?observations.get(fileId):null,snapshot=fileId?snapshots.get(fileId):null;let reasonCode=entry.reasonCode,playCount:number|null=null,lastPlayedAt:string|null=null,observedAt:string|null=null,counterKey:string|null=null;
  if(!reasonCode){
    if(!stored)reasonCode="binding-required";
    else if(stored.config_revision!==config.revision||stored.account_id!==config.userId)reasonCode="binding-needs-review";
    else if(!snapshot?.snapshot)reasonCode=snapshot?.reasonCode??"source-observation-stale";
    else if(!observation)reasonCode="observation-required";
    else if(observation.binding_revision!==digest(stored)||observation.source_db_revision!==snapshot.snapshot.revision)reasonCode="source-observation-stale";
    else{
      let parsed:unknown;try{parsed=JSON.parse(observation.count_evidence);}catch{parsed=null;}const evidence=cacheEvidence.safeParse(parsed),time=Date.parse(observation.observed_at),value=typeof observation.play_count==="number"?observation.play_count:typeof observation.play_count==="string"&&/^\d+$/.test(observation.play_count)?Number(observation.play_count):null;
      if(Number.isFinite(time))observedAt=observation.observed_at;
      if(!Number.isFinite(time)||time>now+30000||now-time>MAX_OBSERVATION_AGE)reasonCode="observation-stale";
      else if(!evidence.success||value===null||!Number.isSafeInteger(value)||value<0||evidence.data.kind==="unknown"||evidence.data.kind==="navidrome-0.64.2-zero"&&value!==0)reasonCode="provider-count-unavailable";
      else if(!evidence.data.counterKey)reasonCode="counter-identity-unavailable";
      else{playCount=value;counterKey=evidence.data.counterKey;lastPlayedAt=observation.last_played_at;const matches=counterKeys.get(counterKey)??[];matches.push(entry.trackId);counterKeys.set(counterKey,matches);}
    }
  }
  return{...entry,playCount,lastPlayedAt,observedAt,reasonCode,counterKey};
 });
 const freshSources=await musicCountDatabaseSources(db,ids,roots()),freshBindings=new Map<string,MusicPlayCountBindingsTable>();
 for(let i=0;i<ids.length;i+=400)for(const row of await db.selectFrom("music_play_count_bindings").selectAll().where("integration_id","=",integrationId).where("file_asset_id","in",ids.slice(i,i+400)).execute())freshBindings.set(row.file_asset_id,row);
 for(const row of rows)if(row.fileAssetId&&row.playCount!==null&&(freshSources.get(row.fileAssetId)?.snapshot?.revision!==snapshots.get(row.fileAssetId)?.snapshot?.revision||digest(freshBindings.get(row.fileAssetId))!==digest(bindings.get(row.fileAssetId)))){row.playCount=null;row.reasonCode="source-observation-stale";}
 for(const row of rows)if(row.counterKey&&(counterKeys.get(row.counterKey)?.length??0)>1){row.playCount=null;row.reasonCode="counter-shared-across-tracks";}
 return {rows};
}
