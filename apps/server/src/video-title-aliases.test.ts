import { randomUUID } from "node:crypto";
import { mkdtempSync,realpathSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { nowIso,type IndexersTable } from "@mediarr/database";
import { MovieRepository,SeriesRepository,IdentityRepository } from "@mediarr/domain";
import { videoTitleAliasCreateReceiptSchema,videoTitleAliasCreateSchema } from "@mediarr/contracts";
import { SearchPlanner,ReleaseDeduper,type IndexerClient,type RawRelease } from "@mediarr/indexers";
import { createAcquisitionTargetRegistry } from "@mediarr/acquisition";
import { DecisionEngine } from "@mediarr/release-engine";
import { loadConfig } from "@mediarr/config";
import { ensureDefaultPolicies,loadDefaultPolicy } from "./services/policy.js";
import { addVideoTitleAlias,readVideoTitleAliases } from "./services/videoTitleAliases.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("reviewed video search titles [$name]",({create})=>{
  let context:TestDbContext;const db=()=>context.handle.db;beforeEach(async()=>{context=await create();await ensureDefaultPolicies(db());});afterEach(async()=>{vi.restoreAllMocks();await context.cleanup();});
  const movie=()=>new MovieRepository(db()).create({title:"Canonical Movie",year:2020,status:"released"});
  async function add(kind:"movie"|"series",id:string,title:string){const before=await readVideoTitleAliases(db(),kind,id);return addVideoTitleAlias(db(),kind,id,{expectedRevision:before.revision,title},"fixture",async()=>undefined);}
  it("adds a normalized aka without changing canonical title or provider identity and rejects stale/duplicate reviews",async()=>{
    const id=await movie(),identities=new IdentityRepository(db());await identities.setExternalAlias(id,{provider:"tmdb",namespace:"movie",value:"123"});
    const before=await readVideoTitleAliases(db(),"movie",id),receipt=await addVideoTitleAlias(db(),"movie",id,{expectedRevision:before.revision,title:"  Translated   Movie  "},"fixture",async()=>undefined);
    expect(videoTitleAliasCreateReceiptSchema.safeParse(receipt).success).toBe(true);expect(receipt.snapshot.aliases[0]).toMatchObject({id:receipt.addedAliasId,title:"Translated Movie",type:"aka",language:null,region:null});
    expect(receipt.snapshot.canonicalTitle).toBe("Canonical Movie");expect(receipt.snapshot.revision).not.toBe(before.revision);
    expect(await db().selectFrom("external_aliases").select("value").where("identity_id","=",id).execute()).toEqual([{value:"123"}]);
    await expect(addVideoTitleAlias(db(),"movie",id,{expectedRevision:before.revision,title:"Other"},"fixture",async()=>undefined)).rejects.toMatchObject({statusCode:409});
    await expect(add("movie",id," translated movie ")).rejects.toMatchObject({statusCode:409});await expect(add("movie",id,"CANONICAL MOVIE")).rejects.toMatchObject({statusCode:409});
    expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);expect(await db().selectFrom("grabs").select("id").execute()).toEqual([]);
  });
  it("preserves legacy alias metadata and capacity without truncating writes into false success",async()=>{
    const id=await movie(),identities=new IdentityRepository(db());
    for(let n=0;n<21;n++){await identities.addTitleAlias(id,`Legacy ${n}`,{type:n===0?"translated":"aka",language:n===0?"nl":null,region:n===0?"BE":null});await db().updateTable("title_aliases").set({created_at:new Date(Date.UTC(2020,0,1,0,0,0,n)).toISOString()}).where("identity_id","=",id).where("title","=",`Legacy ${n}`).execute();}
    const result=await readVideoTitleAliases(db(),"movie",id);expect(result.aliases).toHaveLength(20);expect(result.hasMore).toBe(true);expect(result.aliases.some(alias=>alias.type==="translated" && alias.language==="nl" && alias.region==="BE")).toBe(true);
    await expect(add("movie",id,"Extra")).rejects.toMatchObject({statusCode:409});expect(await db().selectFrom("title_aliases").select("id").where("identity_id","=",id).execute()).toHaveLength(21);
  });
  it("serializes concurrent reviewed additions and rolls back failed authority",async()=>{
    const id=await movie(),before=await readVideoTitleAliases(db(),"movie",id);
    const results=await Promise.allSettled(["First","Second"].map(title=>addVideoTitleAlias(db(),"movie",id,{expectedRevision:before.revision,title},"fixture",async()=>undefined)));
    expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);expect((await readVideoTitleAliases(db(),"movie",id)).aliases).toHaveLength(1);
    const fresh=await readVideoTitleAliases(db(),"movie",id);await expect(addVideoTitleAlias(db(),"movie",id,{expectedRevision:fresh.revision,title:"Denied"},"fixture",async()=>{throw new Error("Denied fixture");})).rejects.toThrow("Denied fixture");expect((await readVideoTitleAliases(db(),"movie",id)).revision).toBe(fresh.revision);
  });
  it("rejects empty, control-containing and oversized alias input",()=>{
    for(const title of [" ","Bad\nTitle","x".repeat(201)])expect(videoTitleAliasCreateSchema.safeParse({expectedRevision:"a".repeat(64),title}).success).toBe(false);
  });
  it("uses the third alias for a real fallback and retains movie-year and episode/season identity fences",async()=>{
    const id=await movie();for(const [index,title] of ["First Alias","Second Alias","Third Alias"].entries()){await add("movie",id,title);await db().updateTable("title_aliases").set({created_at:new Date(Date.UTC(2020,0,1,0,0,0,index)).toISOString()}).where("identity_id","=",id).where("title","=",title).execute();}
    const policy=await loadDefaultPolicy(db()),registry=createAcquisitionTargetRegistry(db(),()=>undefined);
    const resolve=async(resourceRef:string)=>{const registration=registry.forResource(resourceRef);if(!registration)throw new Error("Missing fixture registration");const resolved=await registry.requirePort(registration,"resolve")({resourceRef,policy});if(!resolved)throw new Error("Missing fixture target");return resolved;};
    const target=await resolve(`movie:${id}`);expect(target.intent.aliasQueryLimit).toBe(20);expect(target.target.aliases).toEqual(["First Alias","Second Alias","Third Alias"]);
    const indexer:IndexersTable={id:randomUUID(),name:`Alias indexer ${randomUUID()}`,enabled:1,protocol:"torznab",priority:0,url:"https://fixture.invalid",api_key:null,categories:"[]",definition_id:null,settings:"{}",request_delay_ms:null,rate_limit_per_hour:null,query_limit_per_day:null,grab_limit_per_day:null,minimum_seeders:null,seed_ratio:null,seed_time_minutes:null,pack_seed_time_minutes:null,proxy:null,created_at:nowIso(),updated_at:nowIso()};await db().insertInto("indexers").values(indexer).execute();
    const release=(title:string):RawRelease=>({indexerId:indexer.id,indexerName:indexer.name,title,guid:randomUUID(),protocol:"torrent",downloadUrl:"https://fixture.invalid/release.torrent",magnetUrl:null,infohash:null,sizeBytes:4*1024**3,publishDate:nowIso(),seeders:10,leechers:0,categories:[2000],flags:[]});
    const queries:string[]=[],client:IndexerClient={fetchCapabilities:async()=>({search:{available:true,params:["q"]},movieSearch:{available:false,params:[]},tvSearch:{available:false,params:[]},musicSearch:{available:false,params:[]},bookSearch:{available:false,params:[]},categories:[]}),search:async query=>{queries.push(query.q??"");return query.q?.startsWith("Third Alias")?[release("Third.Alias.2020.1080p.WEB-DL-GRP")]:[];}};
    const found=await new SearchPlanner(db(),()=>client).search(target.intent,[indexer],{fresh:true});expect(queries).toEqual(["Canonical Movie 2020","First Alias 2020","Second Alias 2020","Third Alias 2020"]);expect((await new DecisionEngine(db()).decide(found.groups,target.target,policy)).winner).not.toBeNull();
    const tolerated=new ReleaseDeduper();tolerated.add(release("Third.Alias.2021.1080p.WEB-DL-GRP"));expect((await new DecisionEngine(db()).decide(tolerated.groups(),target.target,policy)).winner).not.toBeNull();
    const rejected=new ReleaseDeduper();rejected.add(release("Third.Alias.2023.1080p.WEB-DL-GRP"));expect((await new DecisionEngine(db()).decide(rejected.groups(),target.target,policy)).winner).toBeNull();
    const series=new SeriesRepository(db()),seriesId=await series.create({title:"Canonical Series"});await series.addSeason(seriesId,1);const episode=await series.addEpisode(seriesId,{seasonNumber:1,episodeNumber:2,airDate:"2020-01-01"});await add("series",seriesId,"Translated Series");
    const episodeTarget=await resolve(`episode:${episode}`),seasonTarget=await resolve(`season:${seriesId}:1`);expect(episodeTarget.target).toMatchObject({aliases:["Translated Series"],season:1,episode:2});expect(seasonTarget.target).toMatchObject({aliases:["Translated Series"],season:1});
    for(const [title,accepted] of [["Translated.Series.S01E02.1080p.WEB-DL-GRP",true],["Translated.Series.S01E03.1080p.WEB-DL-GRP",false],["Translated.Series.S02E02.1080p.WEB-DL-GRP",false]] as const){const groups=new ReleaseDeduper();groups.add(release(title));expect((await new DecisionEngine(db()).decide(groups.groups(),episodeTarget.target,policy)).winner!==null).toBe(accepted);}
  });
  it("enforces current signed-in admin/Observe authority through the actual route without acquisition",async()=>{
    const id=await movie(),directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-search-titles-"))),runtime=createRuntime(db(),{dataDir:directory,pollMs:10000});const app=await buildApp({config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(item=>item.name==="mediarr_session")!.value}`,url=`/api/v1/library/movie/${id}/search-titles`;
      await runtime.mode.setObserve(false);const snapshot=(await app.inject({url,headers:{cookie}})).json();
      expect((await app.inject({url})).statusCode).toBe(401);
      const created=await app.inject({method:"POST",url,headers:{cookie},payload:{expectedRevision:snapshot.revision,title:"Reviewed route alias"}});expect(created.statusCode,created.body).toBe(201);
      const fresh=created.json().snapshot;await runtime.mode.setObserve(true);expect((await app.inject({method:"POST",url,headers:{cookie},payload:{expectedRevision:fresh.revision,title:"Observed"}})).statusCode).toBe(503);await runtime.mode.setObserve(false);
      await db().updateTable("users").set({role:"operator"}).where("username","=","admin").execute();
      expect((await app.inject({url,headers:{cookie}})).statusCode).toBe(200);expect((await app.inject({method:"POST",url,headers:{cookie},payload:{expectedRevision:fresh.revision,title:"Not admin"}})).statusCode).toBe(403);
      await db().updateTable("users").set({role:"admin"}).where("username","=","admin").execute();
      expect((await app.inject({url:`/api/v1/library/series/${id}/search-titles`,headers:{cookie}})).statusCode).toBe(404);
      const authorize=runtime.authorizeDatabaseMutation.bind(runtime);let entered=false;
      vi.spyOn(runtime,"authorizeDatabaseMutation").mockImplementation(async(connection,operation)=>{const capability=await authorize(connection,operation);if(connection.isTransaction){entered=true;await connection.updateTable("users").set({role:"operator"}).where("username","=","admin").execute();}return capability;});
      expect((await app.inject({method:"POST",url,headers:{cookie},payload:{expectedRevision:fresh.revision,title:"Revoked"}})).statusCode).toBe(403);expect(entered).toBe(true);
      vi.restoreAllMocks();
      vi.spyOn(runtime,"authorizeDatabaseMutation").mockImplementation(async(connection,operation)=>{const capability=await authorize(connection,operation);if(connection.isTransaction)await connection.updateTable("app_settings").set({value:"1"}).where("key","=","runtime.denyAllSideEffects").execute();return capability;});
      expect((await app.inject({method:"POST",url,headers:{cookie},payload:{expectedRevision:fresh.revision,title:"Observe changed during grant"}})).statusCode).toBe(503);
      expect((await readVideoTitleAliases(db(),"movie",id)).aliases.map(alias=>alias.title)).toEqual(["Reviewed route alias"]);
      expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);expect(await db().selectFrom("grabs").select("id").execute()).toEqual([]);
    }finally{await app.close();await runtime.stop();
      if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-search-titles-"))throw new Error("Unexpected search-title fixture cleanup target");
      rmSync(directory,{recursive:true,force:true});}
  });
});
