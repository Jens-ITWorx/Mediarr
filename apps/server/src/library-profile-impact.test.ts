import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, MovieRepresentationRepository, SeriesRepository, RepresentationProfileRepository } from "@mediarr/domain";
import { libraryProfileImpactSummarySchema } from "@mediarr/contracts";
import { loadConfig } from "@mediarr/config";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { readVideoTitleImpact } from "./services/videoTitleImpact.js";
import * as impactEvidence from "./services/videoTitleImpact.js";
import { listWanted } from "./services/wanted.js";

// No provider/client/filesystem operation is needed to project registered evidence.
describe.each(await testDialects())("selected title profile impact [$name]", ({create})=>{
  let context:TestDbContext, app:FastifyInstance, runtime:Runtime, directory:string, cookie:string;
  const db=()=>context.handle.db;
  beforeEach(async()=>{
    context=await create(); await ensureDefaultPolicies(db());
    directory=mkdtempSync(path.join(realpathSync(tmpdir()),"mediarr-profile-impact-"));
    runtime=createRuntime(db(),{dataDir:directory,pollMs:10000});
    const config=loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"});
    app=await buildApp({config,dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}});
    cookie=`mediarr_session=${setup.cookies.find(item=>item.name==="mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
  });
  afterEach(async()=>{vi.restoreAllMocks();await app?.close();await runtime?.stop();await context.cleanup();
    if(directory){const target=realpathSync(directory);if(path.dirname(target)!==realpathSync(tmpdir())||!path.basename(target).startsWith("mediarr-profile-impact-"))throw new Error("Unsafe fixture cleanup");rmSync(target,{recursive:true,force:true});}});
  const call=(payload:Record<string,unknown>)=>app.inject({method:"POST",url:"/api/v1/library/mass-edit",headers:{cookie},payload});
  const slot=(key:string)=>({key,label:key,clientTag:key,qualityProfileId:null,rootFolderId:null,required:true});
  async function profiles(kind="movie"){
    const repo=new RepresentationProfileRepository(db());
    const before=await repo.create({name:`Current ${randomUUID()}`,domain:kind,slots:[slot("default")]});
    const after=await repo.create({name:`Requested ${randomUUID()}`,domain:kind,slots:[slot("default"),slot("extra")]});
    return {before,after,request:{representationProfileId:after,expectedRepresentationProfileUpdatedAt:(await repo.get(after))!.updatedAt}};
  }
  async function asset(quality:string){
    const id=randomUUID(),now=nowIso();
    await db().insertInto("file_assets").values({id,path:`/registered/${id}.mkv`,size_bytes:1000,mtime:null,media_info:null,discovered_at:now,verified_at:now,missing_since:null,created_at:now,updated_at:now,device_id:null,inode:null,link_count:null,quick_hash:null,import_quality:quality,post_processing_until:null}).execute();
    return id;
  }
  async function movie(title:string,profileId:string,quality?:string){
    const repo=new MovieRepository(db()),id=await repo.create({title,status:"released"});
    await db().updateTable("movies").set({representation_profile_id:profileId}).where("identity_id","=",id).execute();
    const edition=(await repo.get(id))!.editions[0]!;
    if(quality){
      const reps=new MovieRepresentationRepository(db());
      const rep=await reps.ensureSlot({editionId:edition.id,slotKey:"default",monitored:true,qualityProfileId:null});
      const file=await asset(quality); await reps.attachFile(rep,file); return {id,file};
    }
    return {id,file:null};
  }
  it("counts unique selected titles, keeps unknown/upgrade/missing overlap, and rolls every dry-run write back",async()=>{
    const p=await profiles();
    await db().updateTable("quality_profiles").set({cutoff:"Bluray-1080p"}).execute();
    const positive=await movie("Below cutoff",p.before,"WEBDL-1080p");
    const unknown=await movie("Unknown evidence",p.before,"unclassified-fixture");
    await movie("Unselected missing",p.before);
    const beforeSettings=await db().selectFrom("app_settings").selectAll().orderBy("key").execute();
    const beforeJobs=await db().selectFrom("jobs").select("id").execute();
    const response=await call({kind:"movie",ids:[positive.id,unknown.id,randomUUID()],representationProfile:p.request,dryRun:true});
    expect(response.statusCode,response.body).toBe(200);
    expect(response.json().profileImpact).toEqual({evaluatedTitles:2,blockedTitles:1,unknownTitles:1,missingAfterTitles:2,upgradeAfterTitles:1,newlyMissingTitles:1,newlyUpgradeTitles:0});
    expect(libraryProfileImpactSummarySchema.safeParse(response.json().profileImpact).success).toBe(true);
    // The unknown baseline can already contain other Wanted work; do not count it as newly missing.
    expect(response.json().results[1].impact).toMatchObject({before:{unknown:true},after:{missing:true,unknown:true}});
    expect(response.json().results[0].impact).toEqual({before:{missing:false,upgrade:true,unknown:false},after:{missing:true,upgrade:true,unknown:false}});
    expect((await db().selectFrom("movies").select("representation_profile_id").where("identity_id","=",positive.id).executeTakeFirstOrThrow()).representation_profile_id).toBe(p.before);
    expect(await db().selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(beforeSettings);
    expect(await db().selectFrom("jobs").select("id").execute()).toEqual(beforeJobs);
    expect(await db().selectFrom("grabs").select("id").execute()).toEqual([]);
  });
  it("refuses a stale recorded file or requested quality configuration using the existing opaque revision",async()=>{
    const p=await profiles(),m=await movie("Stale file",p.before,"WEBDL-1080p");
    const body={kind:"movie",ids:[m.id],representationProfile:p.request};
    const preview=(await call({...body,dryRun:true})).json();
    await db().updateTable("file_assets").set({import_quality:"Bluray-1080p"}).where("id","=",m.file!).execute();
    const stale=(await call({...body,expectedRevisions:{[m.id]:preview.results[0].revision}})).json();
    expect(stale.results[0]).toMatchObject({ok:false,code:"CONFLICT"});
    const fresh=(await call({...body,dryRun:true})).json();
    await db().updateTable("quality_profiles").set({cutoff:"Bluray-2160p"}).execute();
    expect((await call({...body,expectedRevisions:{[m.id]:fresh.results[0].revision}})).json().results[0]).toMatchObject({ok:false,code:"CONFLICT"});
  });
  it("keeps real assignment compatibility failures blocked rather than predicting an impossible migration",async()=>{
    const p=await profiles(),m=await movie("Unmapped file",p.before);
    const repo=new MovieRepository(db());await repo.attachFile((await repo.get(m.id))!.editions[0]!.id,await asset("WEBDL-1080p"));
    const response=(await call({kind:"movie",ids:[m.id],representationProfile:p.request,dryRun:true})).json();
    expect(response.results[0]).toMatchObject({ok:false,code:"CONFLICT"});
    expect(response.results[0].impact).toBeUndefined();
    expect(response.profileImpact).toMatchObject({evaluatedTitles:0,blockedTitles:1,unknownTitles:0,missingAfterTitles:0,upgradeAfterTitles:0});
  });
  it("streams beyond 400 episodes, counts one series, and agrees with current Wanted monitoring gates",async()=>{
    const p=await profiles("series"),repo=new SeriesRepository(db());
    const id=await repo.create({title:"Large selected series"});await repo.addSeason(id,1);
    await db().updateTable("series").set({representation_profile_id:p.before}).where("identity_id","=",id).execute();
    for(let n=1;n<=401;n++)await repo.addEpisode(id,{seasonNumber:1,episodeNumber:n,airDate:"2020-01-01",monitored:n===401});
    const result=await readVideoTitleImpact(db(),"series",id,p.after);
    expect(result.flags).toEqual({missing:true,upgrade:false,unknown:false});
    expect((await listWanted(db(),{state:"missing",domain:"series",limit:100})).items).toHaveLength(1);
    const response=(await call({kind:"series",ids:[id],representationProfile:p.request,dryRun:true})).json();
    expect(response.profileImpact).toMatchObject({evaluatedTitles:1,missingAfterTitles:1,newlyMissingTitles:0});
    await db().updateTable("seasons").set({monitored:0}).where("series_identity_id","=",id).execute();
    expect((await readVideoTitleImpact(db(),"series",id,p.after)).flags).toEqual({missing:false,upgrade:false,unknown:false});
  });
  it("does not include unrelated library file changes in a selected title revision",async()=>{
    const p=await profiles(),selected=await movie("Selected identity",p.before,"WEBDL-1080p"),other=await movie("Other identity",p.before,"WEBDL-1080p");
    const before=await readVideoTitleImpact(db(),"movie",selected.id,p.after);
    await db().updateTable("file_assets").set({import_quality:"Bluray-2160p"}).where("id","=",other.file!).execute();
    expect((await readVideoTitleImpact(db(),"movie",selected.id,p.after)).fingerprint).toBe(before.fingerprint);
  });
  it("observes cancellation before reading selected evidence",async()=>{
    const p=await profiles(),m=await movie("Cancelled",p.before);const controller=new AbortController();controller.abort();
    await expect(readVideoTitleImpact(db(),"movie",m.id,p.after,controller.signal)).rejects.toBeDefined();
  });
  it("stops a preview when its HTTP response disconnects after the body was received", async () => {
    const p = await profiles(), m = await movie("Disconnected preview", p.before);
    let entered!: () => void, release!: () => void;
    const arrived = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = impactEvidence.readVideoTitleImpact;
    let observed: AbortSignal | undefined, settled = false;
    vi.spyOn(impactEvidence, "readVideoTitleImpact").mockImplementationOnce(async (...args) => {
      observed = args[4]; entered();
      try { await gate; return await original(...args); } finally { settled = true; }
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const request = fetch(`${origin}/api/v1/library/mass-edit`, { method: "POST", signal: controller.signal,
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ kind: "movie", ids: [m.id], representationProfile: p.request, dryRun: true }),
    }).catch(() => null);
    try {
      await arrived; controller.abort(); await request;
      await vi.waitFor(() => expect(observed?.aborted).toBe(true));
    } finally { controller.abort(); release(); await request; }
    await vi.waitFor(() => expect(settled).toBe(true));
    expect((await db().selectFrom("movies").select("representation_profile_id").where("identity_id", "=", m.id).executeTakeFirstOrThrow()).representation_profile_id).toBe(p.before);
  });
  it.each(["role", "observe"] as const)("refuses a %s change during per-item authorization without committing the profile", async changed => {
    const p = await profiles(), m = await movie("Current writer", p.before);
    await db().updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const body = { kind: "movie", ids: [m.id], representationProfile: p.request };
    const preview = (await call({ ...body, dryRun: true })).json();
    expect(preview.results[0]).toMatchObject({ ok: true, representationProfile: "changed" });
    const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
    let entered = false;
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (connection, operation) => {
      const capability = await authorize(connection, operation);
      if (connection.isTransaction) {
        entered = true;
        if (changed === "role") await connection.updateTable("users").set({ role: "operator" }).where("username", "=", "admin").execute();
        else await connection.updateTable("app_settings").set({ value: "1" }).where("key", "=", "runtime.denyAllSideEffects").execute();
      }
      return capability;
    });
    const response = (await call({ ...body, dryRun: false, expectedRevisions: { [m.id]: preview.results[0].revision } })).json();
    expect(entered).toBe(true);
    expect(response.results[0]).toMatchObject({ ok: false, code: changed === "role" ? "FORBIDDEN" : "EFFECT_DENIED" });
    expect((await db().selectFrom("movies").select("representation_profile_id").where("identity_id", "=", m.id).executeTakeFirstOrThrow()).representation_profile_id).toBe(p.before);
  });
});
