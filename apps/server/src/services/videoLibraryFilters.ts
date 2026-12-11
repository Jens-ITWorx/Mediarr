import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { videoLibraryFacetPageSchema, type VideoLibraryFacetPage } from "@mediarr/contracts/requests/library";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { currentVideoComparisonScope } from "./videoComparisonAccess.js";

export type VideoLibraryKind="movie"|"series";
export type VideoLibraryFacetFamily=VideoLibraryFacetPage["family"];
export interface VideoLibraryFilters {genre?:string|undefined;decade?:number|undefined;year?:number|undefined;subtitle?:string|undefined;rootFolderId?:string|undefined;representationProfileId?:string|undefined}
/** FE115: language tags the subtitle inventory may hold for each filterable language. */
const SUBTITLE_TAGS:Record<string,string[]>={nl:["nl","nld","dut","nl-nl","nl-be"],en:["en","eng","en-us","en-gb"],fr:["fr","fra","fre"],de:["de","deu","ger"],es:["es","spa"],it:["it","ita"]};
export interface VideoLibraryFacetRequest {facetOffset:number;facetLimit:number;facetSearch?:string|undefined}
export type VideoLibraryParentSource=ReturnType<typeof sql<{identity_id:string}>>;
const parentTable=(kind:VideoLibraryKind)=>kind==="movie"?"movies":"series";
const bytes=(db:Db,value:ReturnType<typeof sql>)=>isPostgresDb(db)?sql`octet_length(${value})`:sql`length(cast(${value} as blob))`;
// ECMAScript String.trim whitespace and line terminators, matching the shared query schema.
const QUERY_TRIM_CHARACTERS="\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/** Only actual bounded stored string arrays contribute genre facts. Invalid data is unknown. */
function genres(db:Db){
  const raw=sql`mf.value`;
  const queryTrim=(value:ReturnType<typeof sql>)=>isPostgresDb(db)?sql`btrim(${value},${QUERY_TRIM_CHARACTERS})`:sql`trim(${value},${QUERY_TRIM_CHARACTERS})`;
  const safe=isPostgresDb(db)
    ?sql`case when ${bytes(db,raw)}<=262144 then case when pg_input_is_valid(mf.value,'jsonb') then case when jsonb_typeof(mf.value::jsonb)='array' then mf.value::jsonb else '[]'::jsonb end else '[]'::jsonb end else '[]'::jsonb end`
    :sql`case when ${bytes(db,raw)}<=262144 then case when json_valid(mf.value) then case when json_type(mf.value)='array' then mf.value else '[]' end else '[]' end else '[]' end`;
  return isPostgresDb(db)
    ?sql`select distinct mf.identity_id,g.value#>>'{}' value from metadata_fields mf cross join lateral jsonb_array_elements(${safe}) g(value) where mf.field='genres' and not exists(select 1 from jsonb_array_elements(${safe}) bad(value) where jsonb_typeof(bad.value)<>'string' or length(bad.value#>>'{}') not between 1 and 120 or (bad.value#>>'{}')<>${queryTrim(sql`bad.value#>>'{}'`)})`
    :sql`select distinct mf.identity_id,g.value value from metadata_fields mf cross join json_each(${safe}) g where mf.field='genres' and not exists(select 1 from json_each(${safe}) bad where bad.type<>'text' or length(bad.value) not between 1 and 120 or bad.value<>${queryTrim(sql`bad.value`)})`;
}
function normalized(path:ReturnType<typeof sql>){
  // chr/char avoids dialect-dependent string escape behavior for Windows separators.
  const replaced=sql`replace(${path},${sql.val("\\")},'/')`;
  return sql`case when ${replaced}='/' then '/' else rtrim(${replaced},'/') end`;
}
function boundary(file:ReturnType<typeof sql>,root:ReturnType<typeof sql>){
  const prefix=sql`case when ${root}='/' then '/' else ${root}||'/' end`;
  return sql<boolean>`${root}<>'' and (${file}=${root} or substr(${file},1,length(${prefix}))=${prefix})`;
}
function assets(kind:VideoLibraryKind){
  return kind==="movie"
    ?sql`select e.movie_identity_id parent_id,m.file_asset_id from movie_editions e join movie_edition_files m on m.edition_id=e.id union select e.movie_identity_id parent_id,m.file_asset_id from movie_editions e join movie_representations r on r.edition_id=e.id join movie_representation_files m on m.representation_id=r.id`
    :sql`select e.series_identity_id parent_id,m.file_asset_id from episodes e join episode_file_mappings m on m.episode_identity_id=e.identity_id union select e.series_identity_id parent_id,m.file_asset_id from episodes e join episode_representations r on r.episode_identity_id=e.identity_id join episode_representation_files m on m.representation_id=r.id`;
}
/** Equal normalized roots are aliases, so both IDs truthfully select the same titles. */
function rootFacts(kind:VideoLibraryKind,adult:boolean){
  const file=normalized(sql`f.path`),root=normalized(sql`r.path`),other=normalized(sql`other.path`);
  return sql`select distinct a.parent_id identity_id,r.id value,r.path label from (${assets(kind)}) a join file_assets f on f.id=a.file_asset_id join root_folders r on r.domain=${kind} where f.missing_since is null and ${adult?sql`1=1`:sql`not exists(select 1 from adult_scenes hidden where hidden.file_asset_id=f.id)`} and ${boundary(file,root)} and not exists(select 1 from root_folders other where other.domain=${kind} and length(${other})>length(${root}) and ${boundary(file,other)})`;
}
function profiles(kind:VideoLibraryKind){
  const table=sql.table(parentTable(kind));
  return sql`select t.identity_id,r.id value,coalesce(nullif(r.name,''),r.id) label from ${table} t join representation_profiles r on r.domain=${kind} and (r.id=t.representation_profile_id or (t.representation_profile_id is null and r.is_default=1 and (select count(*) from representation_profiles defaults where defaults.domain=${kind} and defaults.is_default=1)=1))`;
}
/**
 * Titles that own a present private file. Driven from adult_scenes, so the set is built once per
 * statement from the (small) private side instead of from every file of every title.
 */
function hiddenParents(kind:VideoLibraryKind){
  // CROSS JOIN fixes the join order on SQLite (start from the small private side); without table
  // statistics SQLite otherwise walked every episode link first (300 ms per check on live, 1 ms
  // this way). The conditions sit in WHERE, so the same text is valid on PostgreSQL.
  const present=sql`visible_asset.id=hidden.file_asset_id and visible_asset.missing_since is null`;
  return kind==="movie"
    ?sql`select e.movie_identity_id from adult_scenes hidden cross join file_assets visible_asset cross join movie_edition_files m cross join movie_editions e where ${present} and m.file_asset_id=visible_asset.id and e.id=m.edition_id and e.movie_identity_id is not null union select e.movie_identity_id from adult_scenes hidden cross join file_assets visible_asset cross join movie_representation_files m cross join movie_representations r cross join movie_editions e where ${present} and m.file_asset_id=visible_asset.id and r.id=m.representation_id and e.id=r.edition_id and e.movie_identity_id is not null`
    :sql`select e.series_identity_id from adult_scenes hidden cross join file_assets visible_asset cross join episode_file_mappings m cross join episodes e where ${present} and m.file_asset_id=visible_asset.id and e.identity_id=m.episode_identity_id and e.series_identity_id is not null union select e.series_identity_id from adult_scenes hidden cross join file_assets visible_asset cross join episode_representation_files m cross join episode_representations r cross join episodes e where ${present} and m.file_asset_id=visible_asset.id and r.id=m.representation_id and e.identity_id=r.episode_identity_id and e.series_identity_id is not null`;
}
/**
 * Conservative public projection: no returned title can hydrate a shared private present asset.
 * The set is uncorrelated on purpose: correlated per row, it rebuilt every owned file of the title
 * for each row and froze the server once many episodes were missing (one Home read ran for minutes).
 */
export function videoLibraryVisibilityPredicate(kind:VideoLibraryKind,adult:boolean){
  return adult?sql<boolean>`1=1`:sql<boolean>`${sql.ref(`${parentTable(kind)}.identity_id`)} not in (${hiddenParents(kind)})`;
}
/**
 * AU-B6: the ids among `ids` that the public projection hides (a title owning a present private file).
 * Detail routes and the calendar use it so a hidden title is not reachable outside the lists.
 */
export async function hiddenVideoTitles(db:Db,kind:VideoLibraryKind,ids:readonly string[]):Promise<Set<string>>{
  const hidden=new Set<string>(),unique=[...new Set(ids)];
  for(let i=0;i<unique.length;i+=500){
    const chunk=unique.slice(i,i+500);
    const rows=await sql<{identity_id:string}>`select identity_id from ${sql.table(parentTable(kind))} where identity_id in (${sql.join(chunk)}) and not (${videoLibraryVisibilityPredicate(kind,false)})`.execute(db);
    for(const row of rows.rows)hidden.add(row.identity_id);
  }
  return hidden;
}
export function videoLibraryFilterPredicate(db:Db,kind:VideoLibraryKind,filters:VideoLibraryFilters,adult:boolean,omit?:VideoLibraryFacetFamily){
  const predicates:ReturnType<typeof sql<boolean>>[]=[videoLibraryVisibilityPredicate(kind,adult)],id=sql.ref(`${parentTable(kind)}.identity_id`);
  // Each filter is an uncorrelated set built once per statement: correlated, the derived table was
  // rebuilt for every title of the library (the same shape froze Home's insights).
  if(filters.genre!==undefined&&omit!=="genre")predicates.push(sql<boolean>`${id} in (select g.identity_id from (${genres(db)}) g where g.value=${filters.genre})`);
  if(filters.decade!==undefined&&omit!=="decade")predicates.push(sql<boolean>`${sql.ref(`${parentTable(kind)}.year`)}>=${filters.decade} and ${sql.ref(`${parentTable(kind)}.year`)}<${filters.decade+10}`);
  // FE115: exact year, and subtitle presence/absence from the subtitle inventory (embedded + external).
  if(filters.year!==undefined)predicates.push(sql<boolean>`${sql.ref(`${parentTable(kind)}.year`)}=${filters.year}`);
  if(filters.subtitle!==undefined){
    const lacks=filters.subtitle.startsWith("-"),tags=SUBTITLE_TAGS[filters.subtitle.replace(/^-/,"")]??[];
    const present=sql`select owned.parent_id from (${assets(kind)}) owned join file_assets sf on sf.id=owned.file_asset_id where owned.parent_id is not null and sf.missing_since is null`;
    const has=sql`${present} and exists(select 1 from subtitle_artifacts sa where sa.media_file_asset_id=sf.id and sa.superseded_at is null and lower(sa.language) in (${sql.join(tags.map(tag=>sql`${tag}`))}))`;
    predicates.push(lacks?sql<boolean>`${id} in (${present}) and ${id} not in (${has})`:sql<boolean>`${id} in (${has})`);
  }
  if(filters.rootFolderId!==undefined&&omit!=="root")predicates.push(sql<boolean>`${id} in (select roots.identity_id from (${rootFacts(kind,adult)}) roots where roots.value=${filters.rootFolderId})`);
  if(filters.representationProfileId!==undefined&&omit!=="profile")predicates.push(sql<boolean>`${id} in (select profiles.identity_id from (${profiles(kind)}) profiles where profiles.value=${filters.representationProfileId})`);
  return predicates.length?sql<boolean>`(${sql.join(predicates.map(predicate=>sql`(${predicate})`),sql` and `)})`:sql<boolean>`1=1`;
}
function facetFacts(db:Db,kind:VideoLibraryKind,family:VideoLibraryFacetFamily,adult:boolean){
  if(family==="genre")return sql`select identity_id,value,value label from (${genres(db)}) genres`;
  if(family==="root")return rootFacts(kind,adult);
  if(family==="profile")return profiles(kind);
  return sql`select identity_id,cast((year/10)*10 as text) value,cast((year/10)*10 as text) label from ${sql.table(parentTable(kind))} where year>=1900 and year<2100`;
}
export async function readVideoLibraryFacet(db:Db,kind:VideoLibraryKind,family:VideoLibraryFacetFamily,parents:VideoLibraryParentSource,request:VideoLibraryFacetRequest,adult:boolean):Promise<VideoLibraryFacetPage>{
  const values=sql`select f.value,min(f.label) label,count(distinct p.identity_id) count from (${parents}) p join (${facetFacts(db,kind,family,adult)}) f on f.identity_id=p.identity_id group by f.value`;
  const search=request.facetSearch??"",matching=search?isPostgresDb(db)?sql`position(lower(${search}) in lower(v.label))>0`:sql`instr(lower(v.label),lower(${search}))>0`:sql`1=1`;
  // One pass: the window count carries the total on every returned row, so the facts are not computed twice.
  const rows=(await sql<{value:string|null;label:string|null;count:number|string;total:number|string}>`select case when ${bytes(db,sql`v.value`)}<=200 then v.value else null end value,case when ${bytes(db,sql`v.label`)}<=8192 then v.label else null end label,v.count,count(*) over() total from (${values}) v where ${matching} order by v.label,v.value limit ${request.facetLimit} offset ${request.facetOffset}`.execute(db)).rows;
  const items=rows.map(({total:_total,...row})=>({...row,count:Number(row.count)}));
  // A page past the end returns no rows and so no window total; only then is a separate count needed.
  const total=rows.length>0?Number(rows[0]!.total):request.facetOffset>0?Number((await sql<{total:number|string}>`select count(*) total from (${values}) v where ${matching}`.execute(db)).rows[0]!.total):0;
  const nextOffset=request.facetOffset+items.length<total?request.facetOffset+items.length:null;
  return videoLibraryFacetPageSchema.parse({family,items,total,offset:request.facetOffset,limit:request.facetLimit,nextOffset});
}
/**
 * VI069: titles per root folder. A title counts where its current files are; a title without a
 * current file counts in the root it is set up for. Migrated libraries have files but no configured
 * root, so the configured root alone reported 0 for a full library.
 */
export async function readRootFolderTitleCounts(db:Db):Promise<Map<string,number>>{
  const counts=new Map<string,number>();
  for(const kind of ["movie","series"] as const){
    const configured=kind==="movie"
      ?sql`select e.movie_identity_id identity_id,r.root_folder_id value from movie_representations r join movie_editions e on e.id=r.edition_id where r.root_folder_id is not null`
      :sql`select e.series_identity_id identity_id,r.root_folder_id value from episode_representations r join episodes e on e.identity_id=r.episode_identity_id where r.root_folder_id is not null`;
    const rows=(await sql<{value:string;count:number|string}>`with placed as (select identity_id,value from (${rootFacts(kind,false)}) facts) select t.value,count(distinct t.identity_id) count from (select identity_id,value from placed union select c.identity_id,c.value from (${configured}) c where not exists(select 1 from placed p where p.identity_id=c.identity_id)) t group by t.value`.execute(db)).rows;
    for(const row of rows)counts.set(row.value,(counts.get(row.value)??0)+Number(row.count));
  }
  return counts;
}
export async function readVideoLibraryFacets(db:Db,kind:VideoLibraryKind,parents:(family:VideoLibraryFacetFamily)=>Promise<VideoLibraryParentSource>,adult:boolean){
  const result={} as Record<VideoLibraryFacetFamily,VideoLibraryFacetPage>;
  for(const family of ["genre","decade","root","profile"] as const)result[family]=await readVideoLibraryFacet(db,kind,family,await parents(family),{facetOffset:0,facetLimit:100},adult);
  return result;
}

/** The existing signed read boundary, revalidated after the metadata snapshot; no session touch. */
export async function withVideoLibraryRead<T>(req:FastifyRequest,reply:FastifyReply,db:Db,publicOnly:boolean,read:(db:Db,adult:boolean)=>Promise<T>):Promise<T>{
  const controller=new AbortController(),abort=()=>controller.abort(new Error("Video library read disconnected")),close=()=>{if(!reply.raw.writableEnded)abort();};
  req.raw.once("aborted",abort);reply.raw.once("close",close);
  const scoped=db.withPlugin({transformQuery:({node})=>{controller.signal.throwIfAborted();return node;},transformResult:async({result})=>{controller.signal.throwIfAborted();return result;}});
  try{
    if(req.raw.aborted||reply.raw.destroyed)abort();controller.signal.throwIfAborted();
    const before=await currentVideoComparisonScope(req,scoped);
    const transaction=scoped.transaction();
    const result=await(isPostgresDb(scoped)?transaction.setIsolationLevel("repeatable read"):transaction).execute(trx=>read(trx,before.adult&&!publicOnly));
    if((await currentVideoComparisonScope(req,scoped)).key!==before.key)throw new AppError(ErrorCode.FORBIDDEN,"Video library read scope changed",403);
    return result;
  }finally{req.raw.off("aborted",abort);reply.raw.off("close",close);}
}
