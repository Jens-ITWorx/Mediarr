import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { videoUpgradeCandidatesPageSchema } from "@mediarr/contracts";
import { loadConfig } from "@mediarr/config";
import { ensureDefaultPolicies } from "./services/policy.js";
import * as upgradeEvidence from "./services/videoUpgradeCandidates.js";
import { readVideoUpgradeCandidates } from "./services/videoUpgradeCandidates.js";
import { readVideoTitleImpact } from "./services/videoTitleImpact.js";
import { listWanted } from "./services/wanted.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("bounded library upgrade candidates [$name]",({create})=>{
  let context:TestDbContext;
  const db=()=>context.handle.db;
  beforeEach(async()=>{context=await create();await ensureDefaultPolicies(db());await db().updateTable("quality_profiles").set({cutoff:"Bluray-1080p"}).execute();});
  afterEach(async()=>{vi.restoreAllMocks();await context.cleanup();});
  async function asset(quality:string){
    const id=randomUUID(),now=nowIso();await db().insertInto("file_assets").values({id,path:`/registered/${id}.mkv`,size_bytes:1000,mtime:null,media_info:null,discovered_at:now,verified_at:now,missing_since:null,created_at:now,updated_at:now,device_id:null,inode:null,link_count:null,quick_hash:null,import_quality:quality,post_processing_until:null}).execute();return id;
  }
  async function movie(title:string,quality="WEBDL-1080p"){
    const repo=new MovieRepository(db()),id=await repo.create({title,status:"released"});
    await repo.attachFile((await repo.get(id))!.editions[0]!.id,await asset(quality));return id;
  }
  it("pages positive parent cards without false global totals and preserves Wanted evidence",async()=>{
    const expected=[];for(let n=0;n<27;n++)expected.push(await movie(`Title ${String(n).padStart(2,"0")}`));
    await movie("Unknown quality","unclassified-fixture");await movie("Satisfied quality","Bluray-1080p");
    const first=await readVideoUpgradeCandidates(db(),{kind:"movie"});
    expect(first.items.map(item=>item.card.id)).toEqual(expected.slice(0,25));expect(first.complete).toBe(false);
    expect(first.items[0]).toMatchObject({episode:null,evidence:[{slot:"default",currentQuality:"WEBDL-1080p",targetQuality:"Bluray-1080p",reason:"quality_cutoff",currentScore:null,targetScore:null}]});
    const second=await readVideoUpgradeCandidates(db(),{kind:"movie",cursor:first.nextCursor!});
    expect(second.items.map(item=>item.card.id)).toEqual(expected.slice(25));expect(second.complete).toBe(true);expect(second.unknownEvidenceCount).toBe(1);
    expect(second).not.toHaveProperty("filteredTotal");expect(second).not.toHaveProperty("filteredSizeBytes");
    const wanted=await listWanted(db(),{state:"cutoff",domain:"movie",limit:100});
    expect(new Set(wanted.items.map(item=>item.id))).toEqual(new Set(expected));
    expect(wanted.items[0]?.upgrades).toEqual([{slot:"default",current:"WEBDL-1080p",target:"Bluray-1080p",currentScore:0,targetScore:null}]); // FS122: the custom-format score rides along
  });
  it("continues inside a >400 episode parent and skips its remaining episodes after a positive proof",async()=>{
    const repo=new SeriesRepository(db()),id=await repo.create({title:"A large series"});await repo.addSeason(id,1);
    const episodes=[];for(let n=1;n<=403;n++)episodes.push(await repo.addEpisode(id,{seasonNumber:1,episodeNumber:n,title:`Episode ${n}`,airDate:"2020-01-01"}));
    episodes.sort();const positive=episodes[401]!;
    for(const episode of episodes.slice(401))await db().insertInto("episode_file_mappings").values({episode_identity_id:episode,file_asset_id:await asset("WEBDL-1080p")}).execute();
    const later=await repo.create({title:"B next series"});await repo.addSeason(later,1);
    const laterEpisode=await repo.addEpisode(later,{seasonNumber:1,episodeNumber:1,airDate:"2020-01-01"});await db().insertInto("episode_file_mappings").values({episode_identity_id:laterEpisode,file_asset_id:await asset("WEBDL-1080p")}).execute();
    const first=await readVideoUpgradeCandidates(db(),{kind:"series",limit:1});
    expect(first).toMatchObject({items:[],scanned:400,complete:false});expect(first.nextCursor).not.toBeNull();
    const second=await readVideoUpgradeCandidates(db(),{kind:"series",limit:1,cursor:first.nextCursor!});
    expect(second.items.map(item=>item.card.id)).toEqual([id]);expect(second.items[0]?.episode?.id).toBe(positive);
    const episode=await db().selectFrom("episodes").selectAll().where("identity_id","=",positive).executeTakeFirstOrThrow();
    expect(second.items[0]?.episode).toEqual({id:positive,seasonNumber:episode.season_number,episodeNumber:episode.episode_number,title:episode.title});
    const third=await readVideoUpgradeCandidates(db(),{kind:"series",limit:1,cursor:second.nextCursor!});
    expect(third.items.map(item=>item.card.id)).toEqual([later]);expect(third.items.some(item=>item.card.id===id)).toBe(false);
  });
  it("binds strict cursors to kind/query and escapes wildcard query text",async()=>{
    const match=await movie("100%_literal"),other=await movie("100xxliteral");
    const literal=await readVideoUpgradeCandidates(db(),{kind:"movie",q:"%_"});expect(literal.items.map(item=>item.card.id)).toEqual([match]);
    const first=await readVideoUpgradeCandidates(db(),{kind:"movie",limit:1});expect(first.items[0]?.card.id).not.toBe(other);
    await expect(readVideoUpgradeCandidates(db(),{kind:"series",cursor:first.nextCursor!})).rejects.toMatchObject({statusCode:400});
    await expect(readVideoUpgradeCandidates(db(),{kind:"movie",q:"changed",cursor:first.nextCursor!})).rejects.toMatchObject({statusCode:400});
    await expect(readVideoUpgradeCandidates(db(),{kind:"movie",cursor:"malformed"})).rejects.toMatchObject({statusCode:400});
  });
  it("projects custom-format cutoff proof without changing Wanted's legacy quality-upgrade shape",async()=>{
    const id=await movie("Format deficit");
    await db().updateTable("quality_profiles").set({cutoff:"WEBDL-1080p",cutoff_format_score:10}).execute();
    const page=await readVideoUpgradeCandidates(db(),{kind:"movie"});
    expect(page.items[0]).toMatchObject({card:{id},evidence:[{slot:"default",reason:"format_score",currentQuality:"WEBDL-1080p",targetQuality:"WEBDL-1080p",currentScore:0,targetScore:10}]});
    const wanted=await listWanted(db(),{state:"cutoff",domain:"movie"});
    expect(wanted.items[0]?.reasons).toEqual(["default: custom-format score 0 / 10"]);
    expect(wanted.items[0]?.upgrades).toBeUndefined();
    await db().updateTable("quality_profiles").set({upgrades_allowed:0}).execute();
    expect((await readVideoUpgradeCandidates(db(),{kind:"movie"})).items).toEqual([]);
  });
  it("does not promote an unknown cutoff goal into a custom-format upgrade",async()=>{
    const id=await movie("Malformed target goal");
    await db().updateTable("quality_profiles").set({cutoff:"not-a-known-quality",cutoff_format_score:10}).execute();
    const page=await readVideoUpgradeCandidates(db(),{kind:"movie"});
    expect(page.items).toEqual([]);expect(page.unknownEvidenceCount).toBe(1);
    const wanted=await listWanted(db(),{state:"cutoff",domain:"movie"});
    expect(wanted.items).toEqual([]);
    expect(wanted.limitations).toContain("Some assigned quality policies have an unknown cutoff goal; those evaluations are omitted.");
    expect((await readVideoTitleImpact(db(),"movie",id,null)).flags).toEqual({missing:false,upgrade:false,unknown:true});
  });
  it("keeps unknown and recorded-missing evidence out of positive matches",async()=>{
    const unknown=await movie("Unknown","unclassified-fixture"),missing=await movie("Missing"),paused=await movie("Paused");
    await db().updateTable("movies").set({monitored:0}).where("identity_id","=",paused).execute();
    const editions=await db().selectFrom("movie_editions").select("id").where("movie_identity_id","=",missing).execute();
    const links=await db().selectFrom("movie_edition_files").select("file_asset_id").where("edition_id","in",editions.map(row=>row.id)).execute();
    await db().updateTable("file_assets").set({missing_since:nowIso()}).where("id","in",links.map(row=>row.file_asset_id)).execute();
    const page=await readVideoUpgradeCandidates(db(),{kind:"movie"});expect(page.items).toEqual([]);expect(page.unknownEvidenceCount).toBe(1);expect(page.complete).toBe(true);
    expect(page.items.some(item=>[unknown,missing,paused].includes(item.card.id))).toBe(false);
  });
  it("allows signed-in read roles and reuses ordinary card metadata without effects",async()=>{
    const id=await movie("API card"),directory=mkdtempSync(path.join(realpathSync(tmpdir()),"mediarr-upgrade-read-"));
    const runtime=createRuntime(db(),{dataDir:directory,pollMs:10000});
    const app=await buildApp({config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(item=>item.name==="mediarr_session")!.value}`;
      const before=await db().selectFrom("app_settings").selectAll().orderBy("key").execute();
      const response=await app.inject({url:"/api/v1/library/upgrade-candidates?kind=movie",headers:{cookie}});expect(response.statusCode,response.body).toBe(200);expect(videoUpgradeCandidatesPageSchema.safeParse(response.json()).success).toBe(true);
      const normal=(await app.inject({url:"/api/v1/movies",headers:{cookie}})).json().movies.find((row:{id:string})=>row.id===id);
      expect(response.json().items[0].card).toEqual({id:normal.id,title:normal.title,year:normal.year,monitored:normal.monitored,posterUrl:normal.posterUrl});
      await db().updateTable("users").set({role:"user"}).where("username","=","admin").execute();
      expect((await app.inject({url:"/api/v1/library/upgrade-candidates?kind=movie",headers:{cookie}})).statusCode).toBe(200);
      expect((await app.inject({url:"/api/v1/library/upgrade-candidates?kind=movie"})).statusCode).toBe(401);
      expect((await app.inject({url:"/api/v1/library/upgrade-candidates?kind=movie&limit=26",headers:{cookie}})).statusCode).toBe(400);
      expect(await db().selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(before);
      expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);expect(await db().selectFrom("grabs").select("id").execute()).toEqual([]);
    }finally{await app.close();await runtime.stop();const target=realpathSync(directory);if(path.dirname(target)!==realpathSync(tmpdir())||!/^mediarr-upgrade-(read|disconnect)-/.test(path.basename(target)))throw new Error("Unsafe fixture cleanup");rmSync(target,{recursive:true,force:true});}
  });
  it("cancels an in-progress GET when the response socket disconnects after request parsing",async()=>{
    await movie("Disconnected scan");const directory=mkdtempSync(path.join(realpathSync(tmpdir()),"mediarr-upgrade-disconnect-"));
    const runtime=createRuntime(db(),{dataDir:directory,pollMs:10000});
    const app=await buildApp({config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),arrived=new Promise<void>(resolve=>{entered=resolve;});
    let observed:AbortSignal|undefined,settled=false;const original=upgradeEvidence.readVideoUpgradeCandidates;
    vi.spyOn(upgradeEvidence,"readVideoUpgradeCandidates").mockImplementationOnce(async(...args)=>{
      observed=args[2];entered();try{await gate;return await original(...args);}finally{settled=true;}
    });
    const controller=new AbortController();let request:Promise<Response|null>|undefined;
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(item=>item.name==="mediarr_session")!.value}`;
      const origin=await app.listen({host:"127.0.0.1",port:0});
      request=fetch(`${origin}/api/v1/library/upgrade-candidates?kind=movie`,{headers:{cookie},signal:controller.signal}).catch(()=>null);
      await arrived;controller.abort();await request;await vi.waitFor(()=>expect(observed?.aborted).toBe(true));
    }finally{controller.abort();release();await request;await vi.waitFor(()=>expect(settled).toBe(true));await app.close();await runtime.stop();const target=realpathSync(directory);if(path.dirname(target)!==realpathSync(tmpdir())||!/^mediarr-upgrade-(read|disconnect)-/.test(path.basename(target)))throw new Error("Unsafe fixture cleanup");rmSync(target,{recursive:true,force:true});}
    expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);
  });
  it("cancels before scanning evidence",async()=>{const controller=new AbortController();controller.abort();await expect(readVideoUpgradeCandidates(db(),{kind:"movie"},controller.signal)).rejects.toBeDefined();});
});
