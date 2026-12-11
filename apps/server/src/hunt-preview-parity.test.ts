import { randomUUID } from "node:crypto";
import { afterEach,describe,expect,it } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { nowIso,type Db } from "@mediarr/database";
import { EpisodeRepresentationRepository,RepresentationProfileRepository,SeriesRepository,MovieRepository } from "@mediarr/domain";
import { ensureDefaultPolicies,loadPolicyById } from "./services/policy.js";
import { readQualityProfileImpact } from "./services/profileChangeImpact.js";
import { collectUpgradeTargets,listHuntTargetPage } from "./services/huntTargets.js";
import { listWanted } from "./services/wanted.js";
let ctx:TestDbContext;afterEach(async()=>ctx?.cleanup());
const refs=async(db:Db,type:"missing"|"cutoff"|"upgrade",domain:"movie"|"series"="series")=>(await listHuntTargetPage(db,{type,domain},null,100,400)).targets.map(target=>`${target.resourceRef}#${target.representationSlot??"default"}`);
async function fixture(create:()=>Promise<TestDbContext>) {
  ctx = await create();
  const db = ctx.handle.db;
  await ensureDefaultPolicies(db);
  const quality = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
  await db
    .updateTable("quality_profiles")
    .set({
      cutoff: "WEBDL-1080p",
      upgrades_allowed: 1,
      items: JSON.stringify(["WEBDL-1080p", "Bluray-1080p"]),
      quality_groups: null,
    })
    .where("id", "=", quality.id)
    .execute();
  const profileId = await new RepresentationProfileRepository(db).create({
    name: "HD",
    domain: "series",
    isDefault: true,
    slots: [
      {
        key: "hd",
        label: "HD",
        clientTag: "h",
        qualityProfileId: quality.id,
        rootFolderId: null,
        required: true,
      },
    ],
  });
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Impact fixture" });
  await db
    .updateTable("series")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", seriesId)
    .execute();
  await series.addSeason(seriesId, 1);
  const episodeId = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "Pilot",
    airDate: "2020-01-01",
  });
  const reps = new EpisodeRepresentationRepository(db);
  const repId = await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "hd",
    monitored: true,
  });
  const fileId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id: fileId,
      path: "/tv/pilot.mkv",
      size_bytes: 100,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: "WEBDL-1080p",
      post_processing_until: null,
    })
    .execute();
  await reps.attachFile(repId, fileId);
  return { db, seriesId, episodeId, fileId, qualityId: quality.id, target: `episode:${episodeId}#hd` };
}

describe.each(await testDialects())("canonical Hunt and impact parity [$name]",({create})=>{
  it("does not automatically re-search future or unknown-airdate episodes with recorded files",async()=>{
    const {db,qualityId,episodeId,target}=await fixture(create);
    await db.updateTable("quality_profiles").set({cutoff:"Bluray-1080p"}).where("id","=",qualityId).execute();
    expect(await refs(db,"upgrade")).toEqual([target]);
    for(const airDate of ["2099-01-01",null]){
      await db.updateTable("episodes").set({air_date:airDate}).where("identity_id","=",episodeId).execute();
      for(const type of ["cutoff","upgrade"] as const)expect(await refs(db,type)).toEqual([]);
      expect((await readQualityProfileImpact(db,{profileId:qualityId,draft:{}})).impact.searches.upgradeTargetsBefore).toBe(0);
    }
  });
  it("searches only unmet CF goals for both cutoff and upgrade, matching the preview",async()=>{
    const {db,qualityId,target}=await fixture(create),formatId=randomUUID(),at=nowIso();
    await db.insertInto("custom_formats").values({id:formatId,name:"Pilot",spec:JSON.stringify({conditions:[{type:"title",patterns:["pilot"],negate:false}]}),media_domains:JSON.stringify(["series"]),trash_id:null,created_at:at,updated_at:at}).execute();
    await db.updateTable("quality_profiles").set({format_scores:JSON.stringify({[formatId]:100}),cutoff_format_score:50}).where("id","=",qualityId).execute();
    for(const type of ["cutoff","upgrade"] as const)expect(await refs(db,type)).toEqual([]);
    expect((await readQualityProfileImpact(db,{profileId:qualityId,draft:{}})).impact.searches.upgradeTargetsBefore).toBe(0);
    const draft={cutoffFormatScore:150};expect((await readQualityProfileImpact(db,{profileId:qualityId,draft})).impact.searches.newlyEligible).toBe(1);
    await db.updateTable("quality_profiles").set({cutoff_format_score:150}).where("id","=",qualityId).execute();
    for(const type of ["cutoff","upgrade"] as const)expect(await refs(db,type)).toEqual([target]);
    expect((await readQualityProfileImpact(db,{profileId:qualityId,draft:{}})).impact.searches.upgradeTargetsBefore).toBe(1);
  });
  it("uses realized profile overrides for current and overridden-profile scans",async()=>{
    const {db,qualityId,episodeId,target}=await fixture(create),base=await db.selectFrom("quality_profiles").selectAll().where("id","=",qualityId).executeTakeFirstOrThrow(),other=randomUUID();
    await db.insertInto("quality_profiles").values({...base,id:other,name:"Realized override",cutoff:"Bluray-1080p"}).execute();
    await db.updateTable("episode_representations").set({quality_profile_id:other}).where("episode_identity_id","=",episodeId).execute();
    for(const type of ["cutoff","upgrade"] as const)expect(await refs(db,type)).toEqual([target]);
    expect((await collectUpgradeTargets(db,other,undefined)).targets).toEqual([target]);expect((await collectUpgradeTargets(db,qualityId,undefined)).targets).toEqual([]);
    expect((await readQualityProfileImpact(db,{profileId:other,draft:{}})).impact.searches.upgradeTargetsBefore).toBe(1);
    expect((await collectUpgradeTargets(db,other,{...await loadPolicyById(db,other),cutoff:"WEBDL-1080p"})).targets).toEqual([]);
  });
  it("never promotes mixed unknown files or malformed goals into automatic targets",async()=>{
    const {db,qualityId,fileId,episodeId}=await fixture(create),file=await db.selectFrom("file_assets").selectAll().where("id","=",fileId).executeTakeFirstOrThrow(),id=randomUUID();
    await db.updateTable("quality_profiles").set({cutoff:"Bluray-1080p"}).where("id","=",qualityId).execute();
    await db.insertInto("file_assets").values({...file,id,path:"/tv/unknown.mkv",import_quality:"unknown-legacy"}).execute();
    const rep=await db.selectFrom("episode_representations").select("id").where("episode_identity_id","=",episodeId).executeTakeFirstOrThrow();await new EpisodeRepresentationRepository(db).attachFile(rep.id,id);
    for(const type of ["cutoff","upgrade"] as const)expect(await refs(db,type)).toEqual([]);
    expect((await readQualityProfileImpact(db,{profileId:qualityId,draft:{}})).impact.searches.unknownBefore).toBe(1);
    await db.deleteFrom("episode_representation_files").where("file_asset_id","=",id).execute();await db.updateTable("quality_profiles").set({cutoff:"unknown-goal",cutoff_format_score:100}).where("id","=",qualityId).execute();
    for(const type of ["cutoff","upgrade"] as const)expect(await refs(db,type)).toEqual([]);
  });
  it("keeps a default-edition gap in missing even when another edition has a present file",async()=>{
    const {db,qualityId,fileId}=await fixture(create),movies=new MovieRepository(db),id=await movies.create({title:"Default gap",monitored:true});
    await db.updateTable("movies").set({minimum_availability:"legacy_status",status:"released"}).where("identity_id","=",id).execute();
    const edition=await movies.addEdition(id,"Alternate");await movies.attachFile(edition,fileId);
    expect(await refs(db,"missing","movie")).toContain(`movie:${id}#default`);expect(await refs(db,"cutoff","movie")).toEqual([]);expect(await refs(db,"upgrade","movie")).toEqual([]);
    expect((await listWanted(db,{domain:"movie",state:"missing",limit:100})).items.some(item=>item.resourceRef===`movie:${id}`)).toBe(true);
    expect((await readQualityProfileImpact(db,{profileId:qualityId,draft:{cutoff:"Bluray-1080p"}})).impact.searches.scanned).toBeGreaterThanOrEqual(1);
  });
  it("retains slot cursor progress and monitoring gates under canonical cutoff evidence",async()=>{
    const {db,qualityId,seriesId,episodeId}=await fixture(create),profile=new RepresentationProfileRepository(db),at=nowIso();
    const id=await profile.create({name:"Two active slots",domain:"series",isDefault:false,slots:["a","b"].map(key=>({key,label:key,clientTag:key,qualityProfileId:qualityId,rootFolderId:null,required:true}))});
    await db.updateTable("series").set({representation_profile_id:id}).where("identity_id","=",seriesId).execute();
    const reps=new EpisodeRepresentationRepository(db),file=await db.selectFrom("file_assets").selectAll().executeTakeFirstOrThrow();
    for(const key of ["a","b"]){const rep=await reps.ensureSlot({episodeIdentityId:episodeId,slotKey:key,monitored:true});await reps.attachFile(rep,file.id);}
    await db.updateTable("quality_profiles").set({cutoff:"Bluray-1080p",updated_at:at}).where("id","=",qualityId).execute();
    const first=await listHuntTargetPage(db,{domain:"series",type:"upgrade"},null,1,400),second=await listHuntTargetPage(db,{domain:"series",type:"upgrade"},first.nextCursor,1,400);
    expect(first.targets.map(row=>row.representationSlot)).toEqual(["a"]);expect(second.targets.map(row=>row.representationSlot)).toEqual(["b"]);expect(second.nextCursor!>first.nextCursor!).toBe(true);
    await db.updateTable("seasons").set({monitored:0}).where("series_identity_id","=",seriesId).execute();expect(await refs(db,"upgrade")).toEqual([]);expect(await refs(db,"cutoff")).toEqual([]);
    expect((await readQualityProfileImpact(db,{profileId:qualityId,draft:{}})).impact.searches.upgradeTargetsBefore).toBe(0);
  });
});
