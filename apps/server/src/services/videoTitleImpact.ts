import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { sql, type Db } from "@mediarr/database";
import { protectedVideoItems, AcquisitionExclusionRepository, RepresentationProfileRepository, readEpisodeSlotMonitoring, readEpisodeSlotSeasonGates, loadMovieAvailability } from "@mediarr/domain";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { loadPolicyById } from "./policy.js";
import { evaluateVideoWantedEvidence, type VideoFileEvidence, type VideoRepresentationEvidence } from "./videoWantedEvidence.js";

export interface VideoTitleImpactFlags { missing:boolean; upgrade:boolean; unknown:boolean }
/** Explicit selected title only. Series are streamed in 400-episode batches, never a library scan. */
export async function readVideoTitleImpact(db:Db, kind:"movie"|"series", id:string, requestedProfileId:string|null, signal?:AbortSignal) {
  signal?.throwIfAborted();
  const parent = await db.selectFrom(kind === "movie" ? "movies" : "series").selectAll().where("identity_id", "=", id).executeTakeFirst();
  if (!parent) throw new AppError(ErrorCode.NOT_FOUND,applicationMessage("apiMessage.not_found_66bec2bd38",{apiValue0:kind}),404);
  const digest = createHash("sha256");
  const hash = (value:unknown) => { digest.update(JSON.stringify(value)); digest.update("\n"); };
  hash(parent);
  const profiles = new RepresentationProfileRepository(db);
  const profileCache = new Map<string, Awaited<ReturnType<typeof profiles.resolveForItem>>>();
  const policyCache = new Map<string, DecisionPolicy>();
  const acquisitionBlocks = await new AcquisitionExclusionRepository(db).matcher();
  const requested = requestedProfileId ? await profiles.get(requestedProfileId) : await profiles.defaultFor(kind);
  hash({requestedProfileId, requested:requested ?? null});
  const seasons = kind === "series" ? await db.selectFrom("seasons").select(["season_number", "monitored"]).where("series_identity_id", "=", id).orderBy("season_number").execute() : [];
  hash(seasons);
  // Include requested quality configuration even when its new slot currently has no file.
  for (const slot of requested?.slots.length ? requested.slots : [{qualityProfileId:null}]) {
    const key = slot.qualityProfileId ?? "default";
    try { policyCache.set(key, await loadPolicyById(db, slot.qualityProfileId)); }
    catch { hash({ unavailableRequestedPolicy:key }); }
  }
  const flags:VideoTitleImpactFlags = {missing:false,upgrade:false,unknown:false};
  let after = "";
  const now = new Date(), today = now.toISOString().slice(0,10);
  do {
    signal?.throwIfAborted();
    const rows = kind === "movie" ? [{id, domain:"movie" as const, title:parent.title, profile_id:parent.representation_profile_id, monitored:parent.monitored, season_number:null, air_date:null}]
      : (await db.selectFrom("episodes").select(["identity_id as id", "title", "monitored", "season_number", "air_date"])
        .where("series_identity_id", "=", id).where("identity_id", ">", after).orderBy("identity_id").limit(400).execute())
        .map(row => ({...row,domain:"series" as const,profile_id:parent.representation_profile_id}));
    if (!rows.length) break;
    const movieIds = kind === "movie" ? [id] : [], episodeIds = kind === "series" ? rows.map(row=>row.id) : [];
    const reps:VideoRepresentationEvidence[] = [], files:VideoFileEvidence[] = [];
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

    const upgradeProtectedItems = await protectedVideoItems(db,movieIds,episodeIds);
    const monitorIntents = await readEpisodeSlotMonitoring(db, episodeIds), seasonGates = await readEpisodeSlotSeasonGates(db, episodeIds);
    const availability = await loadMovieAvailability(db, movieIds, now);
    const stable = <T>(values:T[]) => [...values].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    hash({upgradeProtectedItems:[...upgradeProtectedItems].sort(),rows,reps:stable(reps),files:stable(files),seasons,monitor:[...monitorIntents].sort().map(([key,value])=>[key,[...value].sort()]),seasonGates:[...seasonGates].sort().map(([key,value])=>[key,[...value].sort()]),availability:[...availability]});
    for (const row of rows) {
      signal?.throwIfAborted();
      const resourceRef = `${kind === "movie" ? "movie" : "episode"}:${row.id}`;
      const itemBlock = acquisitionBlocks.match({domain:kind,resourceRef,title:row.title ?? ""});
      hash({resourceRef,itemBlock});
      if (parent.monitored !== 1 || row.monitored !== 1 || (kind === "movie" && availability.get(id)?.available !== true) ||
        (kind === "series" && (!row.air_date || !(row.air_date.length <= 10 ? row.air_date <= today : row.air_date <= now.toISOString()) || seasons.some(season=>season.season_number===row.season_number && season.monitored===0))) ||
        (itemBlock && itemBlock.scopeType !== "representation")) continue;
      const limitations = new Set<string>();
      const context = {profiles,profileCache,policyCache,reps,files,monitorIntents,seasonGates,acquisitionBlocks,limitations,upgradeProtectedItems};
      for (const state of ["missing","cutoff"] as const) {
        const result = await evaluateVideoWantedEvidence(db,{id:row.id,domain:kind,profile_id:row.profile_id},resourceRef,state,context);
        if (result.reasons.length) flags[state === "missing" ? "missing" : "upgrade"] = true;
        flags.unknown ||= result.unknown;
      }
      const profile = profileCache.get(`${kind}:${row.profile_id ?? "default"}`);
      hash((profile?.slots ?? []).map(slot=>({key:slot.key,block:acquisitionBlocks.match({domain:kind,resourceRef,representationSlot:slot.key})})));
    }
    after = rows[rows.length-1]!.id;
    if (kind === "movie" || rows.length < 400) break;
  } while (true);
  const qualityIds = [...new Set([...policyCache.values()].map(policy=>policy.profileId).concat((requested?.slots ?? []).flatMap(slot=>slot.qualityProfileId ? [slot.qualityProfileId] : [])))];
  hash({profiles:[...profileCache].sort(),policies:[...policyCache].sort(),
    rawPolicies:qualityIds.length ? await db.selectFrom("quality_profiles").selectAll().where("id","in",qualityIds).orderBy("id").execute() : [],
    defaultPolicy:await db.selectFrom("quality_profiles").selectAll().orderBy("created_at").executeTakeFirst(),
    formats:await db.selectFrom("custom_formats").selectAll().orderBy("id").execute()});
  return {flags,fingerprint:digest.digest("hex")};
}
