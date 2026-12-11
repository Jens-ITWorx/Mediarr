import { sql,type Db } from "@mediarr/database";
import { protectedVideoItems, AcquisitionExclusionRepository,RepresentationProfileRepository,loadMovieAvailability,readEpisodeSlotMonitoring,readEpisodeSlotSeasonGates } from "@mediarr/domain";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { evaluateVideoWantedEvidence,type VideoFileEvidence,type VideoRepresentationEvidence } from "./videoWantedEvidence.js";
export const PROFILE_IMPACT_SCAN_LIMIT=400;
interface Candidate {id:string;domain:"movie"|"series";title:string;profile_id:string|null;cursor_key:string}
/** One SQL candidate window and one batch of recorded file mappings shared by both policies. */
export async function readProfileImpactWindow(db:Db,current:DecisionPolicy,draft:DecisionPolicy,signal?:AbortSignal,now=new Date()){
  signal?.throwIfAborted();const today=now.toISOString().slice(0,10);
  const found=(await sql<Candidate>`select * from (
    select m.identity_id id,'movie' domain,m.title,m.representation_profile_id profile_id,'m:' || m.identity_id cursor_key from movies m where m.monitored=1
    union all
    select e.identity_id id,'series' domain,s.title || ' · S' || cast(e.season_number as text) || ' E' || cast(e.episode_number as text) || ' · ' || coalesce(e.title,'Untitled episode') title,s.representation_profile_id profile_id,'e:' || e.identity_id cursor_key from episodes e join series s on s.identity_id=e.series_identity_id
    where s.monitored=1 and e.monitored=1 and e.air_date is not null and ((length(e.air_date)<=10 and e.air_date<=${today}) or (length(e.air_date)>10 and e.air_date<=${now.toISOString()}))
      and not exists(select 1 from seasons sn where sn.series_identity_id=s.identity_id and sn.season_number=e.season_number and sn.monitored=0)
  ) candidates order by cursor_key limit 401`.execute(db)).rows;
  const rows=found.slice(0,PROFILE_IMPACT_SCAN_LIMIT),movieIds=rows.filter(row=>row.domain==="movie").map(row=>row.id),episodeIds=rows.filter(row=>row.domain==="series").map(row=>row.id);
  signal?.throwIfAborted();
  const reps:VideoRepresentationEvidence[]=[],files:VideoFileEvidence[]=[];
  signal?.throwIfAborted();
  if (movieIds.length) {
    reps.push(
      ...(
        await sql<VideoRepresentationEvidence>`select e.movie_identity_id item_id, r.id, r.slot_key, r.monitored, r.quality_profile_id from movie_representations r join movie_editions e on e.id = r.edition_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1)`.execute(
          db
        )
      ).rows
    );
    signal?.throwIfAborted();
    files.push(
      ...(
        await sql<VideoFileEvidence>`select e.movie_identity_id item_id, r.id representation_id, f.path, f.import_quality, f.size_bytes from movie_representations r join movie_editions e on e.id = r.edition_id join movie_representation_files mf on mf.representation_id = r.id join file_assets f on f.id = mf.file_asset_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1) and f.missing_since is null union all select e.movie_identity_id item_id, cast(null as text) representation_id, f.path, f.import_quality, f.size_bytes from movie_editions e join movie_edition_files mf on mf.edition_id = e.id join file_assets f on f.id = mf.file_asset_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1) and f.missing_since is null`.execute(
          db
        )
      ).rows
    );
  }
  signal?.throwIfAborted();
  if (episodeIds.length) {
    reps.push(
      ...(
        await sql<VideoRepresentationEvidence>`select episode_identity_id item_id, id, slot_key, monitored, quality_profile_id from episode_representations where episode_identity_id in (${sql.join(episodeIds)})`.execute(
          db
        )
      ).rows
    );
    signal?.throwIfAborted();
    files.push(
      ...(
        await sql<VideoFileEvidence>`select r.episode_identity_id item_id, r.id representation_id, f.path, f.import_quality, f.size_bytes from episode_representations r join episode_representation_files ef on ef.representation_id = r.id join file_assets f on f.id = ef.file_asset_id where r.episode_identity_id in (${sql.join(episodeIds)}) and f.missing_since is null union all select ef.episode_identity_id item_id, cast(null as text) representation_id, f.path, f.import_quality, f.size_bytes from episode_file_mappings ef join file_assets f on f.id = ef.file_asset_id where ef.episode_identity_id in (${sql.join(episodeIds)}) and f.missing_since is null`.execute(
          db
        )
      ).rows
    );
  }



  signal?.throwIfAborted();
  const profiles=new RepresentationProfileRepository(db),profileCache=new Map<string,Awaited<ReturnType<typeof profiles.resolveForItem>>>();
  const [monitorIntents,seasonGates,acquisitionBlocks,availability,defaultQuality]=await Promise.all([readEpisodeSlotMonitoring(db,episodeIds),readEpisodeSlotSeasonGates(db,episodeIds),new AcquisitionExclusionRepository(db).matcher(),loadMovieAvailability(db,movieIds,now),db.selectFrom("quality_profiles").select("id").orderBy("created_at").executeTakeFirst()]);
  signal?.throwIfAborted();
  const upgradeProtectedItems=await protectedVideoItems(db,movieIds,episodeIds);
  const beforeCache=new Map<string,DecisionPolicy>(),afterCache=new Map<string,DecisionPolicy>();
  // Only the requested effective policy participates; unrelated assignments cannot create a delta.
  const suppress={...current,upgradesAllowed:false};beforeCache.set("default",defaultQuality?.id===current.profileId?current:suppress);afterCache.set("default",defaultQuality?.id===current.profileId?draft:suppress);
  beforeCache.set(current.profileId,current);afterCache.set(current.profileId,draft);
  const before=new Set<string>(),after=new Set<string>(),newly=new Set<string>(),removed=new Set<string>();let unknownBefore=0,unknownAfter=0;
  for(const row of rows){
    signal?.throwIfAborted();const ref=`${row.domain==="movie"?"movie":"episode"}:${row.id}`;
    const block=acquisitionBlocks.match({domain:row.domain,resourceRef:ref,title:row.title});
    if((row.domain==="movie" && availability.get(row.id)?.available!==true) || (block && block.scopeType!=="representation"))continue;
    const key=`${row.domain}:${row.profile_id??"default"}`;
    if(!profileCache.has(key))profileCache.set(key,(row.profile_id?await profiles.get(row.profile_id):await profiles.defaultFor(row.domain))??null);
    signal?.throwIfAborted();
    const profile=profileCache.get(key);
    for(const assignment of [...reps.filter(rep=>rep.item_id===row.id).map(rep=>rep.quality_profile_id),...(profile?.slots??[]).map(slot=>slot.qualityProfileId)]){
      if(assignment && !beforeCache.has(assignment)){beforeCache.set(assignment,suppress);afterCache.set(assignment,suppress);}
    }
    const common={profiles,profileCache,reps,files,monitorIntents,seasonGates,acquisitionBlocks,limitations:new Set<string>(),upgradeProtectedItems};
    const b=await evaluateVideoWantedEvidence(db,row,ref,"cutoff",{...common,policyCache:beforeCache});
    signal?.throwIfAborted();
    const a=await evaluateVideoWantedEvidence(db,row,ref,"cutoff",{...common,policyCache:afterCache});
    signal?.throwIfAborted();if(b.unknown)unknownBefore++;if(a.unknown)unknownAfter++;
    const bTargets=new Set(b.positiveEvidence.map(e=>`${ref}#${e.slot}`)),aTargets=new Set(a.positiveEvidence.map(e=>`${ref}#${e.slot}`));
    for(const target of bTargets){before.add(target);if(!aTargets.has(target) && !a.unknown)removed.add(target);}
    for(const target of aTargets){after.add(target);if(!bTargets.has(target) && !b.unknown)newly.add(target);}
  }
  return {upgradeTargetsBefore:before.size,upgradeTargetsAfter:after.size,newlyEligible:newly.size,noLongerEligible:removed.size,complete:found.length<=PROFILE_IMPACT_SCAN_LIMIT,sampleNewlyEligible:[...newly].slice(0,20),sampleNoLongerEligible:[...removed].slice(0,20),scope:"bounded-current-video-candidates" as const,scanned:rows.length,scanLimit:400 as const,unknownBefore,unknownAfter};
}