import { createHash } from "node:crypto";
import { AppError, ErrorCode, videoUpgradeCandidatesQuerySchema, videoUpgradeCandidatesPageSchema, type VideoUpgradeCandidatesPage } from "@mediarr/contracts";
import { sql, isPostgresDb, type Db } from "@mediarr/database";
import { protectedVideoItems, AcquisitionExclusionRepository, RepresentationProfileRepository, loadMovieAvailability, readEpisodeSlotMonitoring, readEpisodeSlotSeasonGates } from "@mediarr/domain";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { z } from "zod";
import { evaluateVideoWantedEvidence, type VideoFileEvidence, type VideoRepresentationEvidence } from "./videoWantedEvidence.js";
import { projectVideoLibraryCards } from "./videoLibraryCards.js";

const cursorSchema=z.object({version:z.literal(1),kind:z.enum(["movie","series"]),query:z.string().regex(/^[a-f0-9]{64}$/),title:z.string().max(2000),parentId:z.string().uuid(),episodeId:z.string().uuid().nullable(),parentFinished:z.boolean()}).strict();
type Cursor=z.infer<typeof cursorSchema>;
interface Candidate {id:string;parent_id:string;sort_title:string;title:string;year:number|null;monitored:number;profile_id:string|null;season_number:number|null;episode_number:number|null;episode_title:string|null}
const queryHash=(kind:string,q:string)=>createHash("sha256").update(JSON.stringify({kind,q})).digest("hex");
function parseCursor(raw:string|undefined,kind:"movie"|"series",q:string):Cursor|null {
  if(!raw)return null;
  try {
    const parsed=cursorSchema.parse(JSON.parse(Buffer.from(raw,"base64url").toString("utf8")));
    if(parsed.kind!==kind || parsed.query!==queryHash(kind,q) || (kind==="movie" && (!parsed.parentFinished || parsed.episodeId!==null)) || (kind==="series" && !parsed.episodeId))throw new Error("scope mismatch");
    return parsed;
  }catch {throw new AppError(ErrorCode.VALIDATION_FAILED,"Invalid or mismatched upgrade cursor",400);}
}
/** At most 400 evidence targets; a large negative series resumes inside that same parent. */
export async function readVideoUpgradeCandidates(db:Db,input:{kind:"movie"|"series";q?:string;cursor?:string;limit?:number},signal?:AbortSignal,now=new Date()):Promise<VideoUpgradeCandidatesPage> {
  const parsed=videoUpgradeCandidatesQuerySchema.parse(input);
  const kind=parsed.kind,q=parsed.q,limit=parsed.limit;
  const cursor=parseCursor(input.cursor,kind,q);
  signal?.throwIfAborted();
  if(!db.isTransaction){
    const transaction=db.transaction();
    return (isPostgresDb(db)?transaction.setIsolationLevel("repeatable read"):transaction).execute(trx=>readVideoUpgradeCandidates(trx,input,signal,now));
  }
  const today=now.toISOString().slice(0,10),pattern=`%${q.toLowerCase().replace(/[!%_]/g,value=>`!${value}`)}%`;
  const after=cursor ? sql` and (p.sort_title > ${cursor.title} or (p.sort_title = ${cursor.title} and p.identity_id > ${cursor.parentId})${kind==="series" && !cursor.parentFinished ? sql` or (p.sort_title = ${cursor.title} and p.identity_id = ${cursor.parentId} and e.identity_id > ${cursor.episodeId})` : sql``})` : sql``;
  const rows=(kind==="movie" ? await sql<Candidate>`select p.identity_id id,p.identity_id parent_id,p.sort_title,p.title,p.year,p.monitored,p.representation_profile_id profile_id,cast(null as integer) season_number,cast(null as integer) episode_number,cast(null as text) episode_title from movies p where p.monitored=1 and lower(p.title) like ${pattern} escape '!'${after} order by p.sort_title,p.identity_id limit 400`.execute(db)
    : await sql<Candidate>`select e.identity_id id,p.identity_id parent_id,p.sort_title,p.title,p.year,p.monitored,p.representation_profile_id profile_id,e.season_number,e.episode_number,e.title episode_title from episodes e join series p on p.identity_id=e.series_identity_id where p.monitored=1 and e.monitored=1 and e.air_date is not null and ((length(e.air_date)<=10 and e.air_date<=${today}) or (length(e.air_date)>10 and e.air_date<=${now.toISOString()})) and not exists(select 1 from seasons sn where sn.series_identity_id=p.identity_id and sn.season_number=e.season_number and sn.monitored=0) and lower(p.title) like ${pattern} escape '!'${after} order by p.sort_title,p.identity_id,e.identity_id limit 400`.execute(db)).rows;
  signal?.throwIfAborted();
  const movieIds=kind==="movie"?rows.map(row=>row.id):[],episodeIds=kind==="series"?rows.map(row=>row.id):[];
  const reps:VideoRepresentationEvidence[]=[],files:VideoFileEvidence[]=[];
  if (movieIds.length) {
    reps.push(
      ...(
        await sql<VideoRepresentationEvidence>`select e.movie_identity_id item_id, r.id, r.slot_key, r.monitored, r.quality_profile_id from movie_representations r join movie_editions e on e.id = r.edition_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1)`.execute(
          db
        )
      ).rows
    );
    files.push(
      ...(
        await sql<VideoFileEvidence>`select e.movie_identity_id item_id, r.id representation_id, f.path, f.import_quality, f.size_bytes from movie_representations r join movie_editions e on e.id = r.edition_id join movie_representation_files mf on mf.representation_id = r.id join file_assets f on f.id = mf.file_asset_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1) and f.missing_since is null union all select e.movie_identity_id item_id, cast(null as text) representation_id, f.path, f.import_quality, f.size_bytes from movie_editions e join movie_edition_files mf on mf.edition_id = e.id join file_assets f on f.id = mf.file_asset_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1) and f.missing_since is null`.execute(
          db
        )
      ).rows
    );
  }
  if (episodeIds.length) {
    reps.push(
      ...(
        await sql<VideoRepresentationEvidence>`select episode_identity_id item_id, id, slot_key, monitored, quality_profile_id from episode_representations where episode_identity_id in (${sql.join(episodeIds)})`.execute(
          db
        )
      ).rows
    );
    files.push(
      ...(
        await sql<VideoFileEvidence>`select r.episode_identity_id item_id, r.id representation_id, f.path, f.import_quality, f.size_bytes from episode_representations r join episode_representation_files ef on ef.representation_id = r.id join file_assets f on f.id = ef.file_asset_id where r.episode_identity_id in (${sql.join(episodeIds)}) and f.missing_since is null union all select ef.episode_identity_id item_id, cast(null as text) representation_id, f.path, f.import_quality, f.size_bytes from episode_file_mappings ef join file_assets f on f.id = ef.file_asset_id where ef.episode_identity_id in (${sql.join(episodeIds)}) and f.missing_since is null`.execute(
          db
        )
      ).rows
    );
  }


  const profiles=new RepresentationProfileRepository(db),profileCache=new Map<string,Awaited<ReturnType<typeof profiles.resolveForItem>>>(),policyCache=new Map<string,DecisionPolicy>();
  const [monitorIntents,seasonGates,acquisitionBlocks,availability]=await Promise.all([readEpisodeSlotMonitoring(db,episodeIds),readEpisodeSlotSeasonGates(db,episodeIds),new AcquisitionExclusionRepository(db).matcher(),loadMovieAvailability(db,movieIds,now)]);
  const upgradeProtectedItems=await protectedVideoItems(db,movieIds,episodeIds);
  const limitations=new Set<string>(),context={profiles,profileCache,policyCache,reps,files,monitorIntents,seasonGates,acquisitionBlocks,limitations,upgradeProtectedItems};
  const matches:{row:Candidate;evidence:VideoUpgradeCandidatesPage["items"][number]["evidence"];unknown:boolean}[]=[],emitted=new Set<string>();
  let consumed=0,unknownEvidenceCount=0,last:Cursor|null=cursor;
  for(const row of rows){
    signal?.throwIfAborted();
    consumed++;
    if(emitted.has(row.parent_id))continue;
    last={version:1,kind,query:queryHash(kind,q),title:row.sort_title,parentId:row.parent_id,episodeId:kind==="series"?row.id:null,parentFinished:kind==="movie"};
    const resourceRef=`${kind==="movie"?"movie":"episode"}:${row.id}`;
    const block=acquisitionBlocks.match({domain:kind,resourceRef,title:kind==="movie"?row.title:`${row.title} \u00b7 S${row.season_number} E${row.episode_number} \u00b7 ${row.episode_title ?? "Untitled episode"}`});
    if((kind==="movie" && availability.get(row.id)?.available!==true) || (block && block.scopeType!=="representation"))continue;
    const result=await evaluateVideoWantedEvidence(db,{id:row.id,domain:kind,profile_id:row.profile_id},resourceRef,"cutoff",context);
    if(result.unknown)unknownEvidenceCount++;
    if(!result.positiveEvidence.length)continue;
    emitted.add(row.parent_id);last.parentFinished=true;
    matches.push({row,evidence:result.positiveEvidence.slice(0,100),unknown:result.unknown});
    if(matches.length>=limit)break;
  }
  signal?.throwIfAborted();
  const complete=rows.length<400 && consumed===rows.length;
  const nextCursor=complete ? null : last ? Buffer.from(JSON.stringify(last)).toString("base64url") : null;
  const cards=await projectVideoLibraryCards(db,matches.map(({row})=>({identity_id:row.parent_id,title:row.title,year:row.year,monitored:row.monitored})));
  const items=matches.map((match,index)=>({card:cards[index]!,episode:kind==="movie"?null:{id:match.row.id,seasonNumber:match.row.season_number!,episodeNumber:match.row.episode_number!,title:match.row.episode_title},evidence:match.evidence,evidenceUnknown:match.unknown}));
  return videoUpgradeCandidatesPageSchema.parse({kind,q,cursor:input.cursor??null,nextCursor,complete,scanned:consumed,unknownEvidenceCount,items});
}
