import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { ensureDefaultPolicies } from "./services/policy.js";
import { readQualityProfileImpact, planQualityProfileChange } from "./services/profileChangeImpact.js";

/** Change Planner: a quality-profile draft's effect on upgrade (cutoff) Hunt targets. */
let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

async function fixture() {
  ctx = await createSqliteTestDb();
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

describe("quality-profile change impact", () => {
  it("reports slots that would start upgrade searches when the cutoff rises", async () => {
    const { db, qualityId, target } = await fixture();
    const impact = await planQualityProfileChange(db, {
      profileId: qualityId,
      draft: { cutoff: "Bluray-1080p" },
    });
    expect(impact.area).toBe("quality-profile");
    expect(impact.searches).toMatchObject({
      upgradeTargetsBefore: 0,
      upgradeTargetsAfter: 1,
      newlyEligible: 1,
      noLongerEligible: 0,
      complete: true,
      sampleNewlyEligible: [target],
    });
    expect(impact.affectedEntities).toEqual({ value: 1, confidence: "known" });
    expect(impact.estimatedDataMovementBytes.value).toBe(0);
    expect(impact.rollback.possible).toBe(true);
    // Read-only: the stored profile is unchanged.
    const stored = await db
      .selectFrom("quality_profiles")
      .select("cutoff")
      .where("id", "=", qualityId)
      .executeTakeFirstOrThrow();
    expect(stored.cutoff).toBe("WEBDL-1080p");
  });

  it("reports slots that would stop being upgraded when upgrades are turned off", async () => {
    const { db, qualityId, target } = await fixture();
    await db
      .updateTable("quality_profiles")
      .set({ cutoff: "Bluray-1080p" })
      .where("id", "=", qualityId)
      .execute();
    const impact = await planQualityProfileChange(db, {
      profileId: qualityId,
      draft: { upgradesAllowed: false },
    });
    expect(impact.searches).toMatchObject({
      upgradeTargetsBefore: 1,
      upgradeTargetsAfter: 0,
      noLongerEligible: 1,
      sampleNoLongerEligible: [target],
    });
  });

  it("refuses a draft whose cutoff is not allowed or names an unknown quality", async () => {
    const { db, qualityId } = await fixture();
    await expect(
      planQualityProfileChange(db, {
        profileId: qualityId,
        draft: { allowed: ["WEBDL-1080p"], cutoff: "Bluray-1080p" },
      })
    ).rejects.toThrow(/cutoff must be one of the allowed/);
    await expect(
      planQualityProfileChange(db, { profileId: qualityId, draft: { cutoff: "Bogus-9000p" } })
    ).rejects.toThrow(/Unknown quality/);
  });

  it("ignores slots governed by other profiles", async () => {
    const { db } = await fixture();
    const other = randomUUID();
    const base = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    await db
      .insertInto("quality_profiles")
      .values({ ...base, id: other, name: "Unused" })
      .execute();
    const impact = await planQualityProfileChange(db, {
      profileId: other,
      draft: { cutoff: "Bluray-1080p" },
    });
    expect(impact.searches).toMatchObject({ upgradeTargetsBefore: 0, upgradeTargetsAfter: 0 });
  });
});

describe("bounded same-window score impact",()=>{
  it("does not start file evidence reads after disconnect during a held representation query",async()=>{
    const {db,qualityId}=await fixture(),controller=new AbortController();
    let markArrived!:()=>void,release!:()=>void,heldQuery:unknown;
    const arrived=new Promise<void>(resolve=>{markArrived=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;}),queries:string[]=[];
    const tracked=db.withPlugin({transformQuery(args){
      const text=JSON.stringify(args.node);queries.push(text);
      if(text.includes("select episode_identity_id item_id, id, slot_key"))heldQuery=args.queryId;
      return args.node;
    },async transformResult(args){if(args.queryId===heldQuery){markArrived();await gate;}return args.result;}});
    const pending=readQualityProfileImpact(tracked,{profileId:qualityId,draft:{cutoff:"Bluray-1080p"}},{signal:controller.signal});
    await arrived;controller.abort(new Error("Disconnected during representation read"));release();
    await expect(pending).rejects.toThrow("Disconnected during representation read");
    expect(queries.some(text=>text.includes("join episode_representation_files"))).toBe(false);
  });
  it("previews cutoff scores and profile score weights from the same recorded file without writing policy",async()=>{
    const {db,qualityId,target}=await fixture(),formatId=randomUUID(),at=nowIso();
    await db.insertInto("custom_formats").values({id:formatId,name:"Pilot title",spec:JSON.stringify({conditions:[{type:"title",patterns:["pilot"],negate:false}]}),media_domains:JSON.stringify(["series"]),trash_id:null,created_at:at,updated_at:at}).execute();
    await db.updateTable("quality_profiles").set({format_scores:JSON.stringify({[formatId]:100}),cutoff_format_score:50}).where("id","=",qualityId).execute();
    const stored=await db.selectFrom("quality_profiles").selectAll().where("id","=",qualityId).executeTakeFirstOrThrow();
    const draft={formatScores:{[formatId]:10},minFormatScore:75};
    const response=await readQualityProfileImpact(db,{profileId:qualityId,expectedUpdatedAt:stored.updated_at,draft});
    expect(response.binding).toEqual({profileId:qualityId,updatedAt:stored.updated_at,draft});
    expect(response.impact.searches).toMatchObject({scanned:1,scanLimit:400,scope:"bounded-current-video-candidates",complete:true,unknownBefore:0,unknownAfter:0,upgradeTargetsBefore:0,upgradeTargetsAfter:1,newlyEligible:1,sampleNewlyEligible:[target]});
    expect(await db.selectFrom("quality_profiles").selectAll().where("id","=",qualityId).executeTakeFirstOrThrow()).toEqual(stored);
    expect((await planQualityProfileChange(db,{profileId:qualityId,draft:{minFormatScore:200}})).searches).toMatchObject({newlyEligible:0,noLongerEligible:0});
    expect((await planQualityProfileChange(db,{profileId:qualityId,draft:{cutoffFormatScore:150}})).searches).toMatchObject({newlyEligible:1});
  });
  it("marks unknown current evidence separately and does not infer a transition from it",async()=>{
    const {db,qualityId,fileId}=await fixture();await db.updateTable("file_assets").set({import_quality:"unknown-legacy"}).where("id","=",fileId).execute();
    const response=await readQualityProfileImpact(db,{profileId:qualityId,draft:{cutoff:"Bluray-1080p"}});
    expect(response.impact.searches).toMatchObject({scanned:1,complete:true,unknownBefore:1,unknownAfter:1,newlyEligible:0,noLongerEligible:0});expect(response.impact.affectedEntities.confidence).toBe("unknown");
  });
  it("stops at400 candidate rows even when the first window has no positive result",async()=>{
    const {db,qualityId,episodeId,seriesId}=await fixture(),base=await db.selectFrom("episodes").selectAll().where("identity_id","=",episodeId).executeTakeFirstOrThrow(),identity=await db.selectFrom("media_identities").selectAll().where("id","=",episodeId).executeTakeFirstOrThrow();
    const ids=Array.from({length:400},()=>randomUUID());await db.insertInto("media_identities").values(ids.map(id=>({...identity,id}))).execute();
    await db.insertInto("episodes").values(ids.map((id,index)=>({...base,identity_id:id,series_identity_id:seriesId,episode_number:index+2}))).execute();
    const response=await readQualityProfileImpact(db,{profileId:qualityId,draft:{minFormatScore:5}});
    expect(response.impact.searches).toMatchObject({scanned:400,scanLimit:400,complete:false,newlyEligible:0,noLongerEligible:0});expect(response.impact.affectedEntities.confidence).toBe("estimated");
  });
  it("rejects stale profile binding and never exposes a read after current authority changes",async()=>{
    const {db,qualityId}=await fixture();await expect(readQualityProfileImpact(db,{profileId:qualityId,expectedUpdatedAt:"1999-01-01T00:00:00.000Z",draft:{minFormatScore:3}})).rejects.toThrow(/changed/);
    let checks=0;await expect(readQualityProfileImpact(db,{profileId:qualityId,draft:{minFormatScore:3}},{assertCurrent:async()=>{if(++checks===2)throw new Error("Current admin revoked");}})).rejects.toThrow("Current admin revoked");expect(checks).toBe(2);
    const controller=new AbortController();controller.abort(new Error("Disconnected"));await expect(readQualityProfileImpact(db,{profileId:qualityId,draft:{minFormatScore:3}},{signal:controller.signal})).rejects.toThrow("Disconnected");
  });
});
