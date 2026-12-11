import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository, getAudiobookChapterMetadata } from "@mediarr/audiobooks";
import { OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { loadConfig } from "@mediarr/config";
import { analyzeCurrentMediaAsset } from "./mediaAnalysisEvidence.js";
import { compareAudiobookChapterTitles, previewAudiobookChapterTitles, saveAudiobookChapterTitles } from "./audiobookChapterTitles.js";
import * as ChapterTitles from "./audiobookChapterTitles.js";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
const chapters = [{ idx:0,title:"Track 01",startSeconds:0,endSeconds:60 },{idx:1,title:"Hoofdstuk 2",startSeconds:60,endSeconds:120}];
const candidates = chapters.map((chapter,idx)=>({...chapter,title:["The doorway","A difficult choice"][idx]!,partNumber:1,discNumber:null}));
it("replaces only generic names from exact timeline evidence, never guessed, reordered or generic source names",()=>{
  expect(compareAudiobookChapterTitles(chapters,candidates)).toMatchObject({ reasonCodes:[], changes:[{idx:0,from:"Track 01",title:"The doorway"},{idx:1,title:"A difficult choice"}] });
  expect(compareAudiobookChapterTitles([{...chapters[0]!,title:"My retained manual name"},chapters[1]!],candidates).changes).toHaveLength(1);
  for(const source of [candidates.slice(0,1),[{...candidates[0]!,endSeconds:59},candidates[1]!],candidates.map(candidate=>({...candidate,title:"Chapter 01"})),[{...candidates[0]!,idx:5},candidates[1]!]]) expect(compareAudiobookChapterTitles(chapters,source).reasonCodes.length).toBeGreaterThan(0);
});
let ctx:TestDbContext|undefined, directory:string|undefined;
afterEach(async()=>{vi.restoreAllMocks();await ctx?.cleanup();ctx=undefined;if(directory)await rm(directory,{recursive:true,force:true});directory=undefined;});
async function fixture() {
  ctx=await createSqliteTestDb();const db=ctx.handle.db;
  directory=await mkdtemp(path.join(os.tmpdir(),"mediarr-chapter-titles-"));
  const books=new BookRepository(db),author=await books.createAuthor({name:"Author"}),work=await books.addWork(author,{title:"Book"});
  const repo=new AudiobookRepository(db),edition=await repo.createEdition({workIdentityId:work,totalDurationSeconds:120});
  const representation=await repo.createRepresentation({editionIdentityId:edition,kind:"single-file",source:"acquired",isDefault:true});
  const file=path.join(directory,"book.m4b");await writeFile(file,"disposable audio bytes");
  const asset=await new FileAssetRepository(db).upsertByPath({path:file,...await statIdentity(file)});await new OwnershipGraph(db).ingestLibraryFile(asset.id,file);
  await repo.addPart({representationId:representation,part:1,status:"present",fileAssetId:asset.id,durationSeconds:120});
  await repo.setRepresentationStatus(representation,"filled",{partCount:1,totalDurationSeconds:120});
  await repo.setChapters(edition,chapters.map(chapter=>({...chapter,source:"manual",locked:true,provenance:"fixture:generic-manual"})));
  const raw=JSON.stringify({format:{format_name:"mov,mp4,m4a",duration:"120",tags:{title:"Book"}},streams:[{codec_type:"audio",codec_name:"aac",channels:1,bit_rate:"64000"}],chapters:candidates.map(chapter=>({start_time:String(chapter.startSeconds),end_time:String(chapter.endSeconds),tags:{title:chapter.title}}))});
  const runner=vi.fn(async()=>raw),roots:RegisteredRoot[]=[{id:"audio-root",kind:"library",domain:"audiobook",path:directory,writable:true}];
  await analyzeCurrentMediaAsset(db,asset,{signal:new AbortController().signal,assertActive:async()=>undefined},runner);
  runner.mockClear();return{db,repo,edition,representation,file,asset,runner,roots};
}
it("holds changed bytes, current source ownership and pending generated imports before any chapter edit",async()=>{
  const f=await fixture(),before=await getAudiobookChapterMetadata(f.db,f.edition);
  const proposal=await previewAudiobookChapterTitles(f.db,f.edition,f.representation,"actor",()=>f.roots);
  expect(proposal.status).toBe("ready");expect(f.runner).not.toHaveBeenCalled();
  const observed=(await f.db.selectFrom("file_assets").select("media_info").where("id","=",f.asset.id).executeTakeFirstOrThrow()).media_info!;
  const bookTitleOnly=JSON.parse(observed);bookTitleOnly.embeddedAudioMetadata.chapters=[];
  await f.db.updateTable("file_assets").set({media_info:JSON.stringify(bookTitleOnly)}).where("id","=",f.asset.id).execute();
  await f.repo.setChapters(f.edition,[{idx:0,title:"Track 01",startSeconds:0,endSeconds:120,source:"manual",locked:true,provenance:"fixture"}]);
  expect((await previewAudiobookChapterTitles(f.db,f.edition,f.representation,"actor",()=>f.roots)).reasonCodes).toContain("source-chapter-titles-unavailable");
  await f.db.updateTable("file_assets").set({media_info:observed}).where("id","=",f.asset.id).execute();
  await f.repo.setChapters(f.edition,before.chapters);
  await expect(saveAudiobookChapterTitles(f.db,f.edition,{expectedRevision:proposal.expectedRevision,previewToken:proposal.previewToken!},"different-actor",()=>f.roots,async()=>undefined)).rejects.toThrow(/changed/);
  const planId=randomUUID(),now=nowIso();
  await f.db.insertInto("import_plans").values({id:planId,status:"planned",plan:"{}",correlation_id:randomUUID(),created_at:now,updated_at:now,completed_at:null,error:null,op_count:0}).execute();
  await f.db.insertInto("audiobook_import_fulfillments").values({plan_id:planId,edition_identity_id:f.edition,status:"pending",payload:JSON.stringify({purpose:"generated"}),representation_id:null,created_at:now,completed_at:null}).execute();
  await expect(saveAudiobookChapterTitles(f.db,f.edition,{expectedRevision:proposal.expectedRevision,previewToken:proposal.previewToken!},"actor",()=>f.roots,async()=>undefined)).rejects.toThrow(/pending generated import/);
  await f.db.deleteFrom("audiobook_import_fulfillments").where("plan_id","=",planId).execute();
  await f.db.updateTable("ownership_claims").set({active:0}).where("owner_ref","=",f.asset.id).execute();
  expect((await previewAudiobookChapterTitles(f.db,f.edition,f.representation,"actor",()=>f.roots)).reasonCodes).toContain("source-ownership-unverified");
  await new OwnershipGraph(f.db).ingestLibraryFile(f.asset.id,f.file);
  await writeFile(f.file,"externally changed audio");
  await expect(saveAudiobookChapterTitles(f.db,f.edition,{expectedRevision:proposal.expectedRevision,previewToken:proposal.previewToken!},"actor",()=>f.roots,async()=>undefined)).rejects.toThrow(/changed/);
  expect(await getAudiobookChapterMetadata(f.db,f.edition)).toEqual(before);
  expect((await previewAudiobookChapterTitles(f.db,f.edition,f.representation,"actor",()=>f.roots)).reasonCodes).toContain("source-identity-changed");
  await f.repo.setChapters(f.edition,chapters.map(chapter=>({...chapter,title:"My newer correction",source:"manual",locked:true,provenance:"fixture:newer-review"})));
  await expect(saveAudiobookChapterTitles(f.db,f.edition,{expectedRevision:proposal.expectedRevision,previewToken:proposal.previewToken!},"actor",()=>f.roots,async()=>undefined)).rejects.toThrow(/Chapter metadata changed/);
  expect((await getAudiobookChapterMetadata(f.db,f.edition)).chapters[0]!.title).toBe("My newer correction");
});
it("uses measured multipart titles only at exact current part boundaries and refuses duration drift",async()=>{
  const f=await fixture();
  await f.db.updateTable("audiobook_representations").set({kind:"multi-file"}).where("id","=",f.representation).execute();
  await f.db.updateTable("audiobook_parts").set({duration_seconds:60}).where("representation_id","=",f.representation).execute();
  const second=path.join(directory!,"part-2.mp3");await writeFile(second,"second disposable part");
  const asset=await new FileAssetRepository(f.db).upsertByPath({path:second,...await statIdentity(second)});await new OwnershipGraph(f.db).ingestLibraryFile(asset.id,second);
  await f.repo.addPart({representationId:f.representation,part:2,status:"present",fileAssetId:asset.id,durationSeconds:60});
  await f.repo.setRepresentationStatus(f.representation,"filled",{partCount:2,totalDurationSeconds:120});
  for(const [file,title] of [[f.asset,"The doorway"],[asset,"A difficult choice"]] as const) await analyzeCurrentMediaAsset(f.db,file,{signal:new AbortController().signal,assertActive:async()=>undefined},async()=>JSON.stringify({format:{format_name:"mp3",duration:"60",tags:{title}},streams:[{codec_type:"audio",codec_name:"mp3"}],chapters:[]}));
  const proposal=await previewAudiobookChapterTitles(f.db,f.edition,f.representation,"actor",()=>f.roots);
  expect(proposal).toMatchObject({status:"ready",changes:[{idx:0,title:"The doorway",partNumber:1},{idx:1,title:"A difficult choice",partNumber:2}]});
  await f.db.updateTable("audiobook_parts").set({duration_seconds:60.1}).where("representation_id","=",f.representation).where("part_number","=",2).execute();
  await expect(saveAudiobookChapterTitles(f.db,f.edition,{expectedRevision:proposal.expectedRevision,previewToken:proposal.previewToken!},"actor",()=>f.roots,async()=>undefined)).rejects.toThrow(/changed/);
  expect((await previewAudiobookChapterTitles(f.db,f.edition,f.representation,"actor",()=>f.roots)).status).toBe("needs_analysis");
});
it("uses the existing typed analysis job and actual API preview, Observe block and reviewed CAS save without rewriting media",async()=>{
  const f=await fixture(),original=await readFile(f.file);
  const config=loadConfig({MEDIARR_ENV:"test",MEDIARR_LOG_LEVEL:"error",MEDIARR_DATA_DIR:path.join(directory!,"app-data"),MEDIARR_AUDIOBOOK_ROOT:directory!});
  const runtime=createRuntime(f.db,{dataDir:config.dataDir,appConfig:config,pollMs:10,ffprobeRunner:f.runner});
  const app=await buildApp({config,dbHandle:ctx!.handle,runtime});
  try {
    await app.ready();const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"disposable-chapter-password"}});
    const headers={cookie:`mediarr_session=${setup.cookies.find(cookie=>cookie.name==="mediarr_session")!.value}`},url=`/api/v1/audiobooks/${f.edition}`;
    await runtime.mode.setObserve(false);
    const stored=JSON.parse((await f.db.selectFrom("file_assets").select("media_info").where("id","=",f.asset.id).executeTakeFirstOrThrow()).media_info!);delete stored.embeddedAudioMetadata;delete stored.embeddedAudioMetadataStatus;
    await f.db.updateTable("file_assets").set({media_info:JSON.stringify(stored)}).where("id","=",f.asset.id).execute();
    const previewUrl=`${url}/chapter-title-proposal?representationId=${f.representation}`;
    expect((await app.inject({url:previewUrl,headers})).json().status).toBe("needs_analysis");
    const queued=await app.inject({method:"POST",url:`${url}/audio-analysis`,headers,payload:{}});expect(queued.statusCode,queued.body).toBe(202);
    await runtime.engine.start();try{await expect.poll(async()=>(await runtime.engine.get(queued.json().jobId))?.status,{timeout:10000,interval:20}).toBe("succeeded");}finally{await runtime.engine.stop();}
    expect(f.runner).toHaveBeenCalledTimes(1);f.runner.mockClear();
    await runtime.mode.setObserve(true);
    const proposed=await app.inject({url:previewUrl,headers});expect(proposed.statusCode,proposed.body).toBe(200);expect(proposed.json()).toMatchObject({status:"ready",changes:[{idx:0,title:"The doorway"},{idx:1,title:"A difficult choice"}]});
    expect(f.runner).not.toHaveBeenCalled();expect(proposed.body).not.toContain(directory!);
    const body={expectedRevision:proposed.json().expectedRevision,previewToken:proposed.json().previewToken};
    expect([403,503]).toContain((await app.inject({method:"PUT",url:`${url}/chapter-titles`,headers,payload:body})).statusCode);
    await runtime.mode.setObserve(false);
    const saved=await app.inject({method:"PUT",url:`${url}/chapter-titles`,headers,payload:body});expect(saved.statusCode,saved.body).toBe(200);
    expect(saved.json()).toMatchObject({locked:true,chapters:[{idx:0,title:"The doorway",startSeconds:0,endSeconds:60,source:"manual",locked:true},{idx:1,title:"A difficult choice",startSeconds:60,endSeconds:120,source:"manual",locked:true}]});
    expect((await app.inject({method:"PUT",url:`${url}/chapter-titles`,headers,payload:body})).statusCode).toBe(409);
    expect(await readFile(f.file)).toEqual(original);expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    const originalPreview=ChapterTitles.previewAudiobookChapterTitles;
    const revoke=vi.spyOn(ChapterTitles,"previewAudiobookChapterTitles").mockImplementationOnce(async(...args)=>{
      const result=await originalPreview(...args);await f.db.updateTable("users").set({disabled_at:new Date().toISOString()}).execute();return result;
    });
    try{expect((await app.inject({url:previewUrl,headers})).statusCode).toBe(403);}finally{revoke.mockRestore();}
  }finally{await app.close();}
});
