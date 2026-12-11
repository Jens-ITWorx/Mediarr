import { createHash } from "node:crypto";
import path from "node:path";
import { isPostgresDb,nowIso,sql,type Db } from "@mediarr/database";
import { isWithin,type RegisteredRoot } from "@mediarr/storage";
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded=(db:Db,column:string,max:number)=>{const ref=sql.ref(column),bytes=isPostgresDb(db)?sql`octet_length(${ref})`:sql`length(cast(${ref} as blob))`;return sql<string|null>`case when ${bytes}<=${max} then ${ref} else null end`;};
function grouped<T>(rows:T[],key:(row:T)=>string){const result=new Map<string,T[]>();for(const row of rows){const id=key(row),values=result.get(id)??[];values.push(row);result.set(id,values);}return result;}
const foreignTables=["movie_edition_files","movie_representation_files","movie_file_assignments","episode_file_mappings","episode_representation_files","series_file_assignments","edition_format_assets","audiobook_parts","comic_issues","podcast_episodes","creator_media","manga_chapters","game_editions","videos","course_lessons","adult_scenes"] as const;
/** Bulk current database witness for dated observations; never probes or hashes media on a GET. */
export async function musicCountDatabaseSources(db:Db,fileIds:string[],roots:RegisteredRoot[]){
 const ids=[...new Set(fileIds)];const output=new Map<string,Awaited<ReturnType<typeof batch>> extends Map<string,infer V>?V:never>();
 for(let i=0;i<ids.length;i+=400)for(const[id,value]of await batch(db,ids.slice(i,i+400),roots))output.set(id,value);
 return output;
}
async function batch(db:Db,ids:string[],roots:RegisteredRoot[]){
 const [files,primary,renditions,anchors,claims,aliases,foreign]=await Promise.all([
  db.selectFrom("file_assets as f").select(["f.id",bounded(db,"f.path",8192).as("path"),"f.device_id","f.inode","f.mtime","f.size_bytes","f.missing_since","f.post_processing_until"]).where("f.id","in",ids).execute(),
  db.selectFrom("track_file_mappings as m").innerJoin("tracks as t","t.id","m.track_id").innerJoin("album_editions as e","e.id","t.album_edition_id").innerJoin("album_groups as a","a.identity_id","e.album_group_identity_id").select(["m.file_asset_id as fileId","t.id as trackId","t.album_edition_id as editionId","e.album_group_identity_id as albumId","a.artist_identity_id as artistId","t.disc_number","t.track_number","t.recording_external_id"]).where("m.file_asset_id","in",ids).orderBy("m.file_asset_id").orderBy("m.track_id").limit(10001).execute(),
  db.selectFrom("music_representation_files as m").innerJoin("tracks as t","t.id","m.track_id").innerJoin("album_editions as e","e.id","t.album_edition_id").innerJoin("album_groups as a","a.identity_id","e.album_group_identity_id").select(["m.file_asset_id as fileId","t.id as trackId","t.album_edition_id as editionId","e.album_group_identity_id as albumId","a.artist_identity_id as artistId","m.edition_id as boundEditionId","m.representation_id as representationId","t.disc_number","t.track_number","t.recording_external_id"]).where("m.file_asset_id","in",ids).orderBy("m.file_asset_id").orderBy("m.track_id").limit(10001).execute(),
  db.selectFrom("music_file_assignments").select(["file_asset_id as fileId","album_identity_id","edition_id","revision"]).where("file_asset_id","in",ids).execute(),
  db.selectFrom("ownership_claims as c").innerJoin("physical_files as p","p.id","c.physical_file_id").select(["c.owner_ref as fileId","c.path","c.owner_kind","p.device_id","p.inode","p.size_bytes"]).where("c.active","=",1).where("c.owner_kind","=","library").where("c.owner_ref","in",ids).orderBy("c.owner_ref").limit(10001).execute(),
  db.selectFrom("file_assets as f").innerJoin("file_assets as selected",join=>join.onRef("selected.device_id","=","f.device_id").onRef("selected.inode","=","f.inode")).select(["selected.id as fileId","f.id",bounded(db,"f.path",8192).as("path"),sql<boolean>`exists(select 1 from adult_scenes where file_asset_id=f.id)`.as("privateBinding")]).where("selected.id","in",ids).orderBy("selected.id").orderBy("f.id").limit(10001).execute(),
  db.selectFrom("file_assets as selected").select("selected.id").where("selected.id","in",ids).where(eb=>eb.or(foreignTables.map(table=>eb.exists(eb.selectFrom(table).select(sql<number>`1`.as("present")).whereRef("file_asset_id","=","selected.id"))))).execute(),
 ]);
 const byFile=new Map(files.map(file=>[file.id,file])),p=grouped(primary,row=>row.fileId),r=grouped(renditions,row=>row.fileId),a=new Map(anchors.map(row=>[row.fileId,row])),c=grouped(claims,row=>row.fileId),x=grouped(aliases,row=>row.fileId),foreignIds=new Set(foreign.map(row=>row.id));
 const result=new Map<string,{reasonCode:string|null;snapshot:Snapshot|null}>();
 const overBudget=[primary,renditions,claims,aliases].some(rows=>rows.length>10000);
 for(const id of ids){
  const file=byFile.get(id),base=p.get(id)??[],derived=r.get(id)??[],anchor=a.get(id),owned=c.get(id)??[],linked=x.get(id)??[];
  let reason:string|null=null;
  if(overBudget)reason="source-metadata-budget";
  else if(base.length+derived.length!==1||!file?.path||!file.device_id||!file.inode||!file.mtime||!Number.isSafeInteger(Number(file.size_bytes))||Number(file.size_bytes)<=0||file.missing_since!==null||file.post_processing_until&&(!Number.isFinite(Date.parse(file.post_processing_until))||file.post_processing_until>nowIso()))reason="current-music-binding-unavailable";
  if(reason||!file?.path||!file.device_id||!file.inode||!file.mtime){result.set(id,{reasonCode:reason??"current-music-binding-unavailable",snapshot:null});continue;}
  const selected=base[0]??derived[0]!;
  if(foreignIds.has(id))reason="music-owner-ambiguous";
  else if(anchor&&(anchor.album_identity_id!==selected.albumId||anchor.edition_id!==selected.editionId||!/^[a-f0-9]{64}$/.test(anchor.revision)))reason="music-assignment-needs-review";
  else if(derived[0]&&derived[0].boundEditionId!==derived[0].editionId)reason="music-rendition-needs-review";
  else if(owned.length!==1||owned[0]!.path!==file.path||owned[0]!.device_id!==file.device_id||owned[0]!.inode!==file.inode||Number(owned[0]!.size_bytes)!==Number(file.size_bytes))reason="source-ownership-unverified";
  else if(!linked.length||linked.length>100||linked.some(alias=>!alias.path))reason="source-aliases-unavailable";
  else if(!roots.some(root=>root.kind==="library"&&root.domain==="music"&&isWithin(path.resolve(root.path),path.resolve(file.path!))))reason="registered-source-unavailable";
  else if(linked.some(alias=>alias.privateBinding||roots.some(root=>root.domain==="adult"&&isWithin(path.resolve(root.path),path.resolve(alias.path!)))))reason="source-visibility-unavailable";
  if(reason){result.set(id,{reasonCode:reason,snapshot:null});continue;}
  const owner={domain:"music" as const,identityId:selected.trackId,parentId:selected.albumId,editionId:selected.editionId,artistId:selected.artistId,representationId:derived[0]?.representationId??null};
  const currentFile={...file,path:file.path,device_id:file.device_id,inode:file.inode,mtime:file.mtime};
  const revision=digest({file:currentFile,owner,primary:base,renditions:derived,anchor:anchor??null,claims:owned,aliases:linked,roots});
  result.set(id,{reasonCode:null,snapshot:{file:currentFile,owner,aliases:linked,revision}});
 }
 return result;
}
type Snapshot={file:{id:string;path:string;device_id:string;inode:string;mtime:string;size_bytes:number;missing_since:string|null;post_processing_until:string|null};owner:{domain:"music";identityId:string;parentId:string;editionId:string;artistId:string;representationId:string|null};aliases:{id:string;path:string|null}[];revision:string};
