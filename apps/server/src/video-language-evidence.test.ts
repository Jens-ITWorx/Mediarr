import { mkdtempSync,realpathSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { SubtitleInventory } from "@mediarr/subtitles";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import * as languageEvidence from "./services/videoLanguageEvidence.js";
import { randomUUID } from "node:crypto";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository,MovieRepresentationRepository,SeriesRepository,RepresentationProfileRepository,normalizeRepresentationLifecycle,type RepresentationSlot } from "@mediarr/domain";
import { videoLanguageEvidencePageSchema } from "@mediarr/contracts";
import { ensureDefaultPolicies } from "./services/policy.js";
import { setFileLanguages } from "./services/fileLanguageOverride.js";
import { normalizeVideoEvidenceLanguage,recordedVideoLanguageAnalysis,readVideoLanguageEvidence } from "./services/videoLanguageEvidence.js";

const info=(audio:(string|null)[]=["eng"],subtitles:{language:string|null;forced:boolean;hearingImpaired:boolean}[]=[])=>JSON.stringify({analyzedAt:"2026-11-07T12:00:00.000Z",audio:audio.map(language=>({language,codec:"aac",channels:2})),subtitles});
const requirement=(language:string)=>({language,forced:"no" as const,hearingImpaired:"also" as const,minScore:0,cutoffScore:70});
describe("recorded video language tag evidence",()=>{
  it("normalizes Dutch aliases without inventing a Flemish dialect or regional match",()=>{
    for(const raw of ["nl","dut","nld"])expect(normalizeVideoEvidenceLanguage(raw)).toBe("nl");
    expect(normalizeVideoEvidenceLanguage("nl-BE")).toBe("nl-be");expect(normalizeVideoEvidenceLanguage("pt_BR")).toBe("pt-br");expect(normalizeVideoEvidenceLanguage("und")).toBeNull();
    expect(recordedVideoLanguageAnalysis(info([null]),null).audioUnknown).toBe(true);
    expect(recordedVideoLanguageAnalysis("{broken",null).analysisUnknown).toBe(true);
    expect(recordedVideoLanguageAnalysis(info(),"2026-11-08T00:00:00.000Z").stale).toBe(true);
  });
});
describe.each(await testDialects())("read-only owned video language targets [$name]",({create})=>{
  let context:TestDbContext;const db=()=>context.handle.db;
  beforeEach(async()=>{context=await create();await ensureDefaultPolicies(db());});afterEach(async()=>{vi.restoreAllMocks();await context.cleanup();});
  async function language(language:string,audioExclusions:string[]=[],equivalences:Record<string,string[]>={}){
    const id=randomUUID();await db().insertInto("language_profiles").values({id,name:`Language ${language} ${id}`,requirements:JSON.stringify([requirement(language)]),audio_exclusions:JSON.stringify(audioExclusions),equivalences:JSON.stringify(equivalences),created_at:nowIso()}).execute();return id;
  }
  const slot=(key:string,profileId:string|null,enabled=true):RepresentationSlot=>({key,label:key,required:true,clientTag:key,rootFolderId:null,qualityProfileId:null,lifecycle:normalizeRepresentationLifecycle({subtitlesEnabled:enabled,subtitleProfileId:profileId})});
  async function profile(slots:RepresentationSlot[],kind="movie"){
    const repo=new RepresentationProfileRepository(db()),id=await repo.create({domain:kind,name:`Version ${randomUUID()}`,slots});return id;
  }
  async function file(raw:string|null=info()){
    const id=randomUUID(),now=nowIso();await db().insertInto("file_assets").values({id,path:`/registered/${id}.mkv`,size_bytes:1000,mtime:"2026-11-07T11:00:00.000Z",media_info:raw,discovered_at:now,verified_at:now,missing_since:null,created_at:now,updated_at:now,device_id:null,inode:null,link_count:null,quick_hash:null,import_quality:null,post_processing_until:null}).execute();return id;
  }
  async function movie(profileId:string|null=null){
    const repo=new MovieRepository(db()),id=await repo.create({title:"Language evidence",status:"released"});await db().updateTable("movies").set({representation_profile_id:profileId}).where("identity_id","=",id).execute();return {id,edition:(await repo.get(id))!.editions[0]!.id,repo};
  }
  async function attach(edition:string,key:string,asset:string){const reps=new MovieRepresentationRepository(db()),id=await reps.ensureSlot({editionId:edition,slotKey:key,monitored:true});await reps.attachFile(id,asset);return id;}
  async function artifact(asset:string,language:string,kind:"external"|"embedded"="external",superseded=false){await db().insertInto("subtitle_artifacts").values({id:randomUUID(),media_file_asset_id:asset,language,forced:0,hearing_impaired:0,kind,origin:kind==="embedded"?"original":"downloaded",parent_artifact_id:null,path:kind==="embedded"?null:"/recorded/subtitle.srt",stream_index:kind==="embedded"?0:null,provider:null,score:100,format:"text",superseded_at:superseded?nowIso():null,created_at:nowIso()}).execute();}
  it("keeps explicit shared-file ownership policies separate and reports actual settings bindings",async()=>{
    const nl=await language("nl"),en=await language("en"),version=await profile([slot("default",nl),slot("english",en),slot("disabled",nl,false)]),m=await movie(version);
    const asset=await file(info(["nld","nl-BE"],[{language:"dut",forced:false,hearingImpaired:false}]));
    for(const key of ["default","english","disabled"])await attach(m.edition,key,asset);
    const before=await db().selectFrom("app_settings").selectAll().orderBy("key").execute();
    const result=await readVideoLanguageEvidence(db(),"movie",m.id);
    expect(result.scannedTargets).toBe(3);expect(result.versionProfile?.id).toBe(version);expect(result.groups).toHaveLength(3);
    expect(result.groups.find(group=>group.slot==="default")).toMatchObject({subtitlePolicy:{state:"configured",profile:{id:nl}},requirements:[{language:"nl",presentTargets:1,missingTargets:0}],audio:expect.arrayContaining([expect.objectContaining({language:"nl"}),expect.objectContaining({language:"nl-be"})])});
    expect(result.groups.find(group=>group.slot==="english")?.requirements[0]).toMatchObject({language:"en",missingTargets:1,presentTargets:0});
    expect(result.groups.find(group=>group.slot==="disabled")).toMatchObject({subtitlePolicy:{state:"disabled"},requirements:[]});
    expect(result.groups.every(group=>group.qualityProfile?.id)).toBe(true);expect(videoLanguageEvidencePageSchema.safeParse(result).success).toBe(true);
    expect(await db().selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(before);
    expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);expect(await db().selectFrom("grabs").select("id").execute()).toEqual([]);
  });
  it("puts the title's own subtitle profile assignment before the slot profile",async()=>{
    const nl=await language("nl"),en=await language("en"),version=await profile([slot("default",nl),slot("disabled",nl,false)]),m=await movie(version),asset=await file();
    for(const key of ["default","disabled"])await attach(m.edition,key,asset);
    await db().insertInto("subtitle_profile_assignments").values({resource_ref:`movie:${m.id}`,language_profile_id:en,source:"bazarr",updated_at:nowIso()}).execute();
    const result=await readVideoLanguageEvidence(db(),"movie",m.id);
    expect(result.groups.find(group=>group.slot==="default")).toMatchObject({subtitlePolicy:{state:"configured",profile:{id:en}},requirements:[{language:"en"}]});
    expect(result.groups.find(group=>group.slot==="disabled")?.subtitlePolicy.state).toBe("disabled");
    await db().deleteFrom("subtitle_profile_assignments").execute();
    expect((await readVideoLanguageEvidence(db(),"movie",m.id)).groups.find(group=>group.slot==="default")?.subtitlePolicy.profile?.id).toBe(nl);
  });
  it("rejects configured coverage without its actual profile and requirements outside configured policy",async()=>{
    const nl=await language("nl"),version=await profile([slot("default",nl)]),m=await movie(version),asset=await file();await attach(m.edition,"default",asset);
    const page=await readVideoLanguageEvidence(db(),"movie",m.id),group=page.groups[0]!;
    expect(videoLanguageEvidencePageSchema.safeParse({...page,groups:[{...group,subtitlePolicy:{state:"configured",profile:null}}]}).success).toBe(false);
    for(const state of ["disabled","unconfigured","invalid"] as const){
      expect(videoLanguageEvidencePageSchema.safeParse({...page,groups:[{...group,subtitlePolicy:{...group.subtitlePolicy,state}}]}).success).toBe(false);
    }
  });
  it("preserves real named settings bindings for disabled or invalid subtitle policies",async()=>{
    const nl=await language("nl"),version=await profile([slot("default",nl)]),m=await movie(version),asset=await file();await attach(m.edition,"default",asset);
    const page=await readVideoLanguageEvidence(db(),"movie",m.id),group=page.groups[0]!;
    for(const state of ["disabled","invalid"] as const){
      const parsed=videoLanguageEvidencePageSchema.parse({...page,groups:[{...group,subtitlePolicy:{...group.subtitlePolicy,state},requirements:[]}]});
      expect(parsed.groups[0]?.subtitlePolicy.profile?.id).toBe(nl);
    }
  });
  it("uses only actual profile requirements, active external records, and current recorded embedded streams",async()=>{
    const en=await language("en"),version=await profile([slot("default",en)]),m=await movie(version),asset=await file(info());await attach(m.edition,"default",asset);
    await artifact(asset,"nld","embedded");await artifact(asset,"eng","external",true);
    let group=(await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]!;
    expect(group.requirements.map(requirement=>requirement.language)).toEqual(["en"]);expect(group.requirements[0]?.missingTargets).toBe(1);
    await artifact(asset,"eng");group=(await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]!;expect(group.requirements[0]?.presentTargets).toBe(1);
    await db().deleteFrom("language_profiles").where("id","=",en).execute();
    expect((await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]?.subtitlePolicy.state).toBe("invalid");
  });
  it("distinguishes unknown analysis, stale analysis and missing media from missing subtitles",async()=>{
    const nl=await language("nl"),version=await profile([slot("default",nl)]),m=await movie(version),asset=await file(null);await attach(m.edition,"default",asset);
    let group=(await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]!;expect(group.counts.analysisUnknownTargets).toBe(1);expect(group.requirements[0]).toMatchObject({unknownTargets:1,missingTargets:0});
    await db().updateTable("file_assets").set({media_info:info(),mtime:"2026-11-08T00:00:00.000Z"}).where("id","=",asset).execute();await artifact(asset,"nl");
    group=(await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]!;expect(group.counts.staleAnalysisTargets).toBe(1);expect(group.requirements[0]).toMatchObject({unknownTargets:1,presentTargets:0,missingTargets:0});
    await db().updateTable("file_assets").set({missing_since:nowIso()}).where("id","=",asset).execute();group=(await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]!;
    expect(group.counts).toMatchObject({missingMediaTargets:1,presentMediaTargets:0,analysisUnknownTargets:0});expect(group.requirements[0]).toMatchObject({unknownTargets:1,missingTargets:0});
  });
  it("applies a bound audited override and rejects it after the recorded file fingerprint changes",async()=>{
    const m=await movie(),asset=await file();await m.repo.attachFile(m.edition,asset);
    await setFileLanguages(db(),asset,{audioLanguages:["nl"],reason:"Reviewed spoken language"},"fixture",async()=>undefined);
    expect((await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]?.audio.map(audio=>audio.language)).toEqual(["nl"]);
    await db().updateTable("file_assets").set({size_bytes:2000}).where("id","=",asset).execute();
    expect((await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]?.audio.map(audio=>audio.language)).toEqual(["en"]);
  });
  it("honors explicit regional equivalence and audio exclusions without changing the provider ABI",async()=>{
    const nl=await language("nl",["nl"],{}),version=await profile([slot("default",nl)]),m=await movie(version),asset=await file(info(["dut"]));await attach(m.edition,"default",asset);
    expect((await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]?.requirements[0]?.audioExcludedTargets).toBe(1);
    await db().updateTable("file_assets").set({media_info:info(["eng"],[{language:"nl-BE",forced:false,hearingImpaired:false}])}).where("id","=",asset).execute();
    expect((await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]?.requirements[0]?.missingTargets).toBe(1);
    await db().updateTable("language_profiles").set({equivalences:JSON.stringify({nl:["nl-be"]})}).where("id","=",nl).execute();
    expect((await readVideoLanguageEvidence(db(),"movie",m.id)).groups[0]?.requirements[0]?.presentTargets).toBe(1);
  });
  it("pages followed aired episode-slot targets beyond 200 without exposing all files",async()=>{
    const nl=await language("nl"),version=await profile([slot("default",nl)],"series"),repo=new SeriesRepository(db()),id=await repo.create({title:"Paged language series"});await repo.addSeason(id,1);
    await db().updateTable("series").set({representation_profile_id:version}).where("identity_id","=",id).execute();
    for(let number=1;number<=201;number++)await repo.addEpisode(id,{seasonNumber:1,episodeNumber:number,airDate:"2020-01-01"});
    await repo.addEpisode(id,{seasonNumber:1,episodeNumber:202,airDate:"2099-01-01"});await repo.addEpisode(id,{seasonNumber:1,episodeNumber:203,airDate:"2020-01-01",monitored:false});
    const first=await readVideoLanguageEvidence(db(),"series",id);expect(first).toMatchObject({scannedTargets:200,complete:false});expect(first.groups[0]?.counts.missingMediaTargets).toBe(200);
    const second=await readVideoLanguageEvidence(db(),"series",id,{cursor:first.nextCursor!});expect(second).toMatchObject({scannedTargets:1,complete:true});
    expect(JSON.stringify(first)).not.toContain("media_info");expect(JSON.stringify(first)).not.toContain("/registered/");
    await expect(readVideoLanguageEvidence(db(),"series",id,{slot:"other",cursor:first.nextCursor!})).rejects.toMatchObject({statusCode:404});
    await db().updateTable("language_profiles").set({requirements:JSON.stringify([requirement("en")])}).where("id","=",nl).execute();
    await expect(readVideoLanguageEvidence(db(),"series",id,{cursor:first.nextCursor!})).rejects.toMatchObject({statusCode:409});
    await db().updateTable("seasons").set({monitored:0}).where("series_identity_id","=",id).execute();expect((await readVideoLanguageEvidence(db(),"series",id)).scannedTargets).toBe(0);
  });
  it("exposes an authenticated bounded read without inventory writes and cancels a disconnected HTTP response",async()=>{
    const nl=await language("nl"),version=await profile([slot("default",nl)]),m=await movie(version),asset=await file();await attach(m.edition,"default",asset);
    const directory=mkdtempSync(path.join(tmpdir(),"mediarr-language-read-")),runtime=createRuntime(db(),{dataDir:directory,pollMs:10000});
    const app=await buildApp({config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    let release:(()=>void)|undefined,request:Promise<Response|null>|undefined;
    const controller=new AbortController();
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(item=>item.name==="mediarr_session")!.value}`;
      const embedded=vi.spyOn(SubtitleInventory.prototype,"syncEmbedded"),external=vi.spyOn(SubtitleInventory.prototype,"discoverExternal");
      const beforeSettings=await db().selectFrom("app_settings").selectAll().orderBy("key").execute(),beforeArtifacts=await db().selectFrom("subtitle_artifacts").selectAll().execute();
      const url=`/api/v1/library/movie/${m.id}/language-evidence`;
      const response=await app.inject({url,headers:{cookie}});expect(response.statusCode,response.body).toBe(200);expect(videoLanguageEvidencePageSchema.safeParse(response.json()).success).toBe(true);
      expect((await app.inject({url})).statusCode).toBe(401);expect((await app.inject({url:`${url}?limit=201`,headers:{cookie}})).statusCode).toBe(400);
      await db().updateTable("users").set({role:"user"}).where("username","=","admin").execute();expect((await app.inject({url,headers:{cookie}})).statusCode).toBe(200);
      expect(embedded).not.toHaveBeenCalled();expect(external).not.toHaveBeenCalled();
      expect(await db().selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(beforeSettings);expect(await db().selectFrom("subtitle_artifacts").selectAll().execute()).toEqual(beforeArtifacts);expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);
      let entered!:()=>void;const arrived=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      let observed:AbortSignal|undefined,settled=false;const original=languageEvidence.readVideoLanguageEvidence;
      vi.spyOn(languageEvidence,"readVideoLanguageEvidence").mockImplementationOnce(async(...args)=>{observed=args[4];entered();try{await gate;return await original(...args);}finally{settled=true;}});
      const origin=await app.listen({host:"127.0.0.1",port:0});request=fetch(`${origin}${url}`,{headers:{cookie},signal:controller.signal}).catch(()=>null);
      await arrived;controller.abort();await request;await vi.waitFor(()=>expect(observed?.aborted).toBe(true));
      if(!release)throw new Error("Disconnected language read did not install its gate");
      release();await vi.waitFor(()=>expect(settled).toBe(true));
    }finally{controller.abort();release?.();await request;await app.close();await runtime.stop();
      const resolved=realpathSync(directory);
      if(path.dirname(resolved)!==realpathSync(tmpdir()) || !path.basename(resolved).startsWith("mediarr-language-read-"))throw new Error("Unsafe language fixture cleanup target");
      rmSync(resolved,{recursive:true,force:true});}
  });
  it("does not invent Dutch requirements without a configured language profile and respects cancellation",async()=>{
    const m=await movie(),asset=await file();await m.repo.attachFile(m.edition,asset);
    const result=await readVideoLanguageEvidence(db(),"movie",m.id);expect(result.groups[0]).toMatchObject({subtitlePolicy:{state:"unconfigured"},requirements:[]});
    const controller=new AbortController();controller.abort();await expect(readVideoLanguageEvidence(db(),"movie",m.id,{},controller.signal)).rejects.toBeDefined();
  });
});
