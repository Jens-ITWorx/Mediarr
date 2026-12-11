import { createHash } from "node:crypto";
import { z } from "zod";
import { sql,type Db } from "@mediarr/database";
import { AppError,ErrorCode } from "@mediarr/contracts";

export const musicPlayCountScopeSchema=z.discriminatedUnion("kind",[
 z.object({kind:z.literal("album"),albumId:z.uuid(),editionId:z.uuid(),representationId:z.uuid().optional()}).strict(),
 z.object({kind:z.literal("artist"),artistId:z.uuid()}).strict(),
]);
export type MusicPlayCountScope=z.infer<typeof musicPlayCountScopeSchema>;
export type MusicCountEntry={trackId:string;albumId:string;editionId:string;title:string;fileAssetId:string|null;representationId:string|null;reasonCode:string|null};
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const batches=(values:string[])=>Array.from({length:Math.ceil(values.length/400)},(_,i)=>values.slice(i*400,(i+1)*400));
export async function selectMusicPlayCountCatalog(db:Db,input:MusicPlayCountScope){
 const scope=musicPlayCountScopeSchema.parse(input);let incomplete=false;
 let albumRows:{identity_id:string;title:string}[];
 if(scope.kind==="album"){
  const row=await db.selectFrom("album_groups").select(["identity_id",sql<string>`substr(title,1,256)`.as("title")]).where("identity_id","=",scope.albumId).executeTakeFirst();if(!row)throw new AppError(ErrorCode.NOT_FOUND,"Music album not found",404);albumRows=[row];
 }else{
  if(!await db.selectFrom("artists").select("identity_id").where("identity_id","=",scope.artistId).executeTakeFirst())throw new AppError(ErrorCode.NOT_FOUND,"Music artist not found",404);
  albumRows=await db.selectFrom("album_groups").select(["identity_id",sql<string>`substr(title,1,256)`.as("title")]).where("artist_identity_id","=",scope.artistId).orderBy("identity_id").limit(1001).execute();if(albumRows.length>1000){incomplete=true;albumRows=albumRows.slice(0,1000);}
 }
 const editions:{id:string;album_group_identity_id:string}[]=[];
 for(const ids of batches(albumRows.map(album=>album.identity_id))){let query=db.selectFrom("album_editions").select(["id","album_group_identity_id"]).where("album_group_identity_id","in",ids);query=scope.kind==="album"?query.where("id","=",scope.editionId):query.where("is_default","=",1);const rows=await query.orderBy("id").limit(5001).execute();editions.push(...rows);if(editions.length>5000){incomplete=true;break;}}
 const selected=new Map<string,string>(),unresolvedAlbums:string[]=[];
 for(const album of albumRows){const matches=editions.filter(edition=>edition.album_group_identity_id===album.identity_id);if(matches.length===1)selected.set(album.identity_id,matches[0]!.id);else unresolvedAlbums.push(album.identity_id);}
 if(scope.kind==="album"&&!selected.has(scope.albumId))throw new AppError(ErrorCode.CONFLICT,"Selected music edition no longer belongs to this album",409);
 if(scope.kind==="album"&&scope.representationId){const rep=await db.selectFrom("music_representations").select("id").where("id","=",scope.representationId).where("edition_id","=",scope.editionId).where("status","=","prepared").executeTakeFirst();if(!rep)throw new AppError(ErrorCode.CONFLICT,"Selected music representation changed",409);}
 const tracks:{id:string;album_edition_id:string;title:string}[]=[];
 for(const ids of batches([...selected.values()])){tracks.push(...await db.selectFrom("tracks").select(["id","album_edition_id",sql<string>`substr(title,1,256)`.as("title")]).where("album_edition_id","in",ids).orderBy("id").limit(5001).execute());if(tracks.length>5000){incomplete=true;break;}}
 tracks.sort((a,b)=>a.id.localeCompare(b.id));if(tracks.length>5000)tracks.length=5000;
 type Mapping={trackId:string;fileId:string;representationId:string|null};const mappings:Mapping[]=[];
 for(const ids of batches([...selected.values()])){
  if(!(scope.kind==="album"&&scope.representationId))mappings.push(...(await db.selectFrom("track_file_mappings as m").innerJoin("tracks as t","t.id","m.track_id").select(["m.track_id as trackId","m.file_asset_id as fileId"]).where("t.album_edition_id","in",ids).orderBy("m.track_id").orderBy("m.file_asset_id").limit(10001).execute()).map(row=>({...row,representationId:null})));
  let query=db.selectFrom("music_representation_files as m").select(["m.track_id as trackId","m.file_asset_id as fileId","m.representation_id as representationId"]).where("m.edition_id","in",ids);if(scope.kind==="album"&&scope.representationId)query=query.where("m.representation_id","=",scope.representationId);
  mappings.push(...await query.orderBy("m.track_id").orderBy("m.file_asset_id").limit(10001).execute());if(mappings.length>10000){mappings.length=10000;incomplete=true;break;}
 }
 const byEdition=new Map([...selected].map(([albumId,editionId])=>[editionId,albumId])),byTrack=new Map<string,Mapping[]>();
 for(const mapping of mappings){const current=byTrack.get(mapping.trackId)??[];current.push(mapping);byTrack.set(mapping.trackId,current);}
 const entries:MusicCountEntry[]=tracks.map(track=>{const files=byTrack.get(track.id)??[],only=files.length===1?files[0]!:null;return{trackId:track.id,albumId:byEdition.get(track.album_edition_id)!,editionId:track.album_edition_id,title:track.title,fileAssetId:only?.fileId??null,representationId:only?.representationId??null,reasonCode:!files.length?"track-file-unavailable":files.length!==1?"track-files-ambiguous":null};});
 for(const[albumId,editionId]of selected)if(!entries.some(entry=>entry.editionId===editionId))unresolvedAlbums.push(albumId);
 const albums=albumRows.map(album=>({albumId:album.identity_id,title:album.title,editionId:selected.get(album.identity_id)??null}));
 return{scope,entries,albums,unresolvedAlbums:[...new Set(unresolvedAlbums)],incomplete,revision:digest({scope,albums:albums.map(({title:_title,...album})=>album),entries:entries.map(({title:_title,...entry})=>entry),unresolvedAlbums,incomplete})};
}
