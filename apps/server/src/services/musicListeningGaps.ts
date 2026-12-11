import {createHash} from "node:crypto";
import {z} from "zod";
import {AppError,ErrorCode} from "@mediarr/contracts";
import {sql,type Db} from "@mediarr/database";
import type {LastFmListeningPage,LastFmPeriod} from "@mediarr/integrations";
import type {MusicBrainzArtistProfile,MusicBrainzReleaseGroupPage,ProviderFieldValues} from "@mediarr/metadata";

export const musicListeningGapInput=z.object({period:z.enum(["1month","3month","6month","12month"]),limit:z.number().int().min(1).max(10).default(10)}).strict();
export interface MusicListeningGapReads {
  topArtists:(integrationId:string,period:LastFmPeriod,limit:number,signal?:AbortSignal)=>Promise<LastFmListeningPage>;
  artistProfile:(mbid:string,signal?:AbortSignal)=>Promise<MusicBrainzArtistProfile>;
  releaseGroupsPage:(mbid:string,signal?:AbortSignal)=>Promise<MusicBrainzReleaseGroupPage>;
  releaseGroup:(mbid:string,signal?:AbortSignal)=>Promise<ProviderFieldValues>;
}
const identity=z.string().uuid(),label=z.string().trim().min(1).max(512);
const listeningPage=z.object({username:z.string().max(64),period:musicListeningGapInput.shape.period,observedAt:z.iso.datetime(),incomplete:z.boolean(),artists:z.array(z.object({mbid:identity.nullable(),name:label,playCount:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),reasonCode:z.string().max(64).nullable()})).max(10)});
const groupPage=z.object({releaseGroups:z.array(z.object({mbid:identity,title:label,primaryType:z.string().max(128).nullable(),secondaryTypes:z.array(z.string().max(128)).max(32),firstReleaseDate:z.string().max(10).nullable(),year:z.number().int().nullable(),albumType:z.string().max(32)})).max(100),offset:z.literal(0),total:z.number().int().nonnegative(),nextOffset:z.number().int().nonnegative().nullable(),skipped:z.number().int().nonnegative()});
function changed():never{throw new AppError(ErrorCode.CONFLICT,"Listening recommendation source changed. Refresh and review again.",409);}
export async function musicListeningGapConfiguration(db:Db,integrationId:string){
 const row=await db.selectFrom("integrations").select(["kind","enabled",sql<string|null>`case when length(settings)<=262144 then settings else null end`.as("settings")]).where("id","=",integrationId).executeTakeFirst();
 if(!row||row.kind!=="lastfm"||row.enabled!==1||!row.settings)changed();
 let parsed:unknown;try{parsed=JSON.parse(row.settings);}catch{changed();}
 const settings=z.object({username:z.string().regex(/^[a-z0-9_-]{1,64}$/i)}).safeParse(parsed);if(!settings.success)changed();
 return{username:settings.data.username,revision:createHash("sha256").update(JSON.stringify([row.kind,row.enabled,row.settings])).digest("hex")};
}
/** Explicit, bounded suggestions only. It grants no identity, monitoring or acquisition authority. */
export async function previewMusicListeningGaps(db:Db,integrationId:string,input:unknown,reads:MusicListeningGapReads,options:{assertCurrent:()=>Promise<void>;signal?:AbortSignal}){
 const selection=musicListeningGapInput.parse(input),config=await musicListeningGapConfiguration(db,integrationId);
 async function current(){options.signal?.throwIfAborted();await options.assertCurrent();if((await musicListeningGapConfiguration(db,integrationId)).revision!==config.revision)changed();options.signal?.throwIfAborted();}
 async function guarded<T>(read:()=>Promise<T>){await current();try{return await read();}finally{await current();}}
 const page=listeningPage.parse(await guarded(()=>reads.topArtists(integrationId,selection.period,selection.limit,options.signal)));
 if(page.username!==config.username||page.period!==selection.period||page.artists.length>selection.limit)changed();
 type Recommendation={releaseGroupMbid:string;title:string;year:number|null;firstReleaseDate:string|null};
 type Artist={artistMbid:string|null;artistId:string|null;name:string;playCount:number;status:"ready"|"unresolved";reasonCode:string|null;incomplete:boolean;recommendations:Recommendation[]};
 const artists:Artist[]=[],seen=new Set<string>(),artistWitnesses=new Map<string,string>();let inspectedArtists=0,incomplete=page.incomplete;
 for(const top of page.artists){
  const row:Artist={artistMbid:top.mbid,artistId:null,name:top.name,playCount:top.playCount,status:"unresolved",reasonCode:top.reasonCode,incomplete:false,recommendations:[]};artists.push(row);
  if(top.playCount===0){row.reasonCode="no-listening-evidence";continue;}
  if(!top.mbid){incomplete=true;continue;}
  if(seen.has(top.mbid.toLowerCase()))changed();seen.add(top.mbid.toLowerCase());
  if(inspectedArtists>=3){row.reasonCode="artist-budget-reached";row.incomplete=true;incomplete=true;continue;}inspectedArtists++;
  const holders=await guarded(()=>db.selectFrom("external_aliases as e").innerJoin("media_identities as i","i.id","e.identity_id").select(["i.id","i.kind"]).where("e.provider","=","musicbrainz").where("e.namespace","=","artist").where(sql<string>`lower(e.value)`,"=",top.mbid!.toLowerCase()).limit(2).execute());
  artistWitnesses.set(top.mbid,JSON.stringify(holders));
  if(holders.length>1||holders.some(holder=>holder.kind!=="artist")){row.reasonCode="library-artist-ambiguous";incomplete=true;continue;}row.artistId=holders[0]?.id??null;
  let profile:MusicBrainzArtistProfile,catalog:z.infer<typeof groupPage>;
  try{profile=await guarded(()=>reads.artistProfile(top.mbid!,options.signal));catalog=groupPage.parse(await guarded(()=>reads.releaseGroupsPage(top.mbid!,options.signal)));}catch(error){await current();if(error instanceof AppError)throw error;row.reasonCode="artist-catalog-unavailable";incomplete=true;continue;}
  if(profile.mbid.toLowerCase()!==top.mbid.toLowerCase()||!label.safeParse(profile.name).success){row.reasonCode="artist-identity-unverified";incomplete=true;continue;}row.name=profile.name;
  const groups=catalog.releaseGroups.slice(0,25),ids=groups.map(group=>group.mbid.toLowerCase());
  if(new Set(ids).size!==ids.length){row.reasonCode="release-group-identity-ambiguous";incomplete=true;continue;}
  row.incomplete=catalog.nextOffset!==null||catalog.skipped>0||catalog.releaseGroups.length>25;
  const known=ids.length?await guarded(()=>db.selectFrom("external_aliases").select("value").where("provider","=","musicbrainz").where("namespace","=","album").where(sql<string>`lower(value)`,"in",ids).execute()):[],existing=new Set(known.map(alias=>alias.value.toLowerCase()));
  let attempted=0;row.status="ready";row.reasonCode=null;
  for(const group of groups){
   if(existing.has(group.mbid.toLowerCase())||group.primaryType!=="Album"||group.secondaryTypes.length!==0)continue;
   if(attempted>=3){row.incomplete=true;break;}attempted++;
   let verified:ProviderFieldValues;try{verified=await guarded(()=>reads.releaseGroup(group.mbid,options.signal));}catch(error){await current();if(error instanceof AppError)throw error;row.incomplete=true;continue;}
   const aliases=verified.aliases??[],matched=aliases.filter(alias=>alias.namespace==="music"),credit=aliases.filter(alias=>alias.namespace==="musicbrainz-artist");
   if(verified.noMatch||matched.length!==1||matched[0]?.value.toLowerCase()!==group.mbid.toLowerCase()||credit.length!==1||credit[0]?.value.toLowerCase()!==top.mbid.toLowerCase()||verified.fields.albumType!=="Album"||verified.fields.title!==group.title){row.incomplete=true;continue;}
   // A newly added wishlist is already known; never recommend it as a missing album.
   const lateKnown=await guarded(()=>db.selectFrom("external_aliases").select("id").where("provider","=","musicbrainz").where("namespace","=","album").where(sql<string>`lower(value)`,"=",group.mbid.toLowerCase()).limit(1).executeTakeFirst());if(lateKnown)continue;
   row.recommendations.push({releaseGroupMbid:group.mbid.toLowerCase(),title:group.title,year:group.year,firstReleaseDate:group.firstReleaseDate});
  }
  if(row.incomplete)incomplete=true;
 }
 for(const row of artists){
  if(!row.artistMbid||!artistWitnesses.has(row.artistMbid))continue;
  const latest=await guarded(()=>db.selectFrom("external_aliases as e").innerJoin("media_identities as i","i.id","e.identity_id").select(["i.id","i.kind"]).where("e.provider","=","musicbrainz").where("e.namespace","=","artist").where(sql<string>`lower(e.value)`,"=",row.artistMbid!.toLowerCase()).limit(2).execute());if(JSON.stringify(latest)!==artistWitnesses.get(row.artistMbid))changed();
 }
 const proposed=artists.flatMap(row=>row.recommendations.map(group=>group.releaseGroupMbid));
 if(proposed.length){const latest=await guarded(()=>db.selectFrom("external_aliases").select("value").where("provider","=","musicbrainz").where("namespace","=","album").where(sql<string>`lower(value)`,"in",proposed).execute()),known=new Set(latest.map(alias=>alias.value.toLowerCase()));for(const row of artists)row.recommendations=row.recommendations.filter(group=>!known.has(group.releaseGroupMbid));}
 await current();
 return{integrationId,period:selection.period,observedAt:page.observedAt,incomplete,inspectedArtists,artists};
}
