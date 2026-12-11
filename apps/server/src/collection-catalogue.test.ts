import { randomUUID } from "node:crypto";
import { mkdtempSync,realpathSync,rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { beforeEach,afterEach,describe,expect,it,vi } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { isPostgresDb,nowIso,sql } from "@mediarr/database";
import { IdentityRepository,MovieRepository,MediaCollectionRepository,RepresentationProfileRepository,RootFolderRepository } from "@mediarr/domain";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime,type Runtime } from "./services/runtime.js";
import { getLibraryTagCatalog } from "./services/library-tags.js";
import { CollectionCatalogue,catalogueRevision } from "./services/collectionCatalogue.js";
import { applyCollectionMember,reviewCollectionMembers,type CollectionIdentityEvidence } from "./services/collectionMemberAdd.js";
import type { CollectionCatalogueDetail } from "@mediarr/contracts";
import type { FastifyInstance } from "fastify";
describe.each(await testDialects())("reviewed collection catalogue [$name]",({name,create})=>{
  let context:TestDbContext,runtime:Runtime,app:FastifyInstance,directory:string,cookie:string,profileId:string,setup:{representationProfileId:string;expectedRepresentationProfileUpdatedAt:string;tagIds:number[];expectedTagCatalogRevision:string};
  const db=()=>context.handle.db;
  let detail:CollectionCatalogueDetail;
  beforeEach(async()=>{
    context=await create();directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-catalogue-")));runtime=createRuntime(db(),{dataDir:directory,pollMs:10000});
    app=await buildApp({dbHandle:context.handle,runtime,config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),webDistDir:path.join(directory,"no-web")});
    await app.ready(); // Exercise the actual application route registration.
    const created=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}});cookie=`mediarr_session=${created.cookies.find(row=>row.name==="mediarr_session")!.value}`;await runtime.mode.setObserve(false);
    const root=await new RootFolderRepository(db()).create({domain:"movie",path:path.join(directory,"movies"),label:"Movies"});
    profileId=await new RepresentationProfileRepository(db()).create({name:"Reviewed Movies",domain:"movie",isDefault:false,slots:[{key:"default",label:"Default",required:true,clientTag:"movie",qualityProfileId:null,rootFolderId:root}]});
    const profile=await new RepresentationProfileRepository(db()).get(profileId);setup={representationProfileId:profileId,expectedRepresentationProfileUpdatedAt:profile!.updatedAt,tagIds:[],expectedTagCatalogRevision:(await getLibraryTagCatalog(db())).revision};
    detail={tmdbId:"100",title:"Chosen collection",posterUrl:null,parts:Array.from({length:5},(_,i)=>({tmdbId:String(i+1),title:`Part ${i+1}`,year:2000+i,posterUrl:null}))};
    vi.spyOn(runtime.metadataGovernor,"schedule").mockImplementation(async(_provider,_priority,work)=>work());
    vi.spyOn(runtime.tmdb,"isConfigured").mockResolvedValue(true);vi.spyOn(runtime.tmdb,"searchCollections").mockResolvedValue({hits:[{tmdbId:"100",title:detail.title,posterUrl:null}],moreResults:"no"});
    vi.spyOn(runtime.tmdb,"collectionDetails").mockImplementation(async()=>detail);vi.spyOn(runtime.tmdb,"collectionMovieIdentity").mockResolvedValue({imdbId:null,complete:true});
  });
  afterEach(async()=>{vi.restoreAllMocks();await app?.close();await runtime?.stop();await context?.cleanup();if(directory){if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-catalogue-"))throw Error("Unexpected catalogue cleanup target");rmSync(directory,{recursive:true,force:true});}});
  const post=(url:string,payload:object)=>app.inject({method:"POST",url:`/api/v1${url}`,headers:{cookie},payload});
  const collection=()=>new MediaCollectionRepository(db()).create({domain:"movie",title:detail.title,provider:"tmdb",externalRef:detail.tmdbId,monitored:false,monitorMode:"none"});
  const review=async(id:string)=>(await app.inject({url:`/api/v1/collections/${id}/member-review?offset=0`,headers:{cookie}})).json();
  it("hydrates visible choices with actual counts and caches detail without choosing or creating a result",async()=>{
    const first=await app.inject({url:"/api/v1/collections/catalogue/search?q=Chosen",headers:{cookie}});expect(first.statusCode,first.body).toBe(200);expect(first.json().results[0]).toMatchObject({tmdbId:"100",filmCount:5,dataState:"known",revision:catalogueRevision(detail)});
    await app.inject({url:"/api/v1/collections/catalogue/search?q=Chosen",headers:{cookie}});expect(runtime.tmdb.collectionDetails).toHaveBeenCalledTimes(1);expect(await db().selectFrom("media_collections").select("identity_id").execute()).toEqual([]);
    vi.mocked(runtime.tmdb.collectionDetails).mockRejectedValue(new Error("incomplete"));const catalogue=new CollectionCatalogue(runtime);expect((await catalogue.search("Different")).results[0]).toMatchObject({filmCount:null,revision:null,dataState:"unknown"});
  });
  it("hydrates only five visible choices and stops before further detail calls after cancellation",async()=>{
    vi.mocked(runtime.tmdb.searchCollections).mockResolvedValue({hits:Array.from({length:8},(_,i)=>({tmdbId:String(100+i),title:`Choice ${i}`,posterUrl:null})),moreResults:"yes"});
    vi.mocked(runtime.tmdb.collectionDetails).mockImplementation(async id=>({...detail,tmdbId:id}));
    const catalogue=new CollectionCatalogue(runtime),result=await catalogue.search("Choices");expect(result.results).toHaveLength(5);expect(result.moreResults).toBe("yes");expect(runtime.tmdb.collectionDetails).toHaveBeenCalledTimes(5);
    vi.mocked(runtime.tmdb.collectionDetails).mockClear();const controller=new AbortController();vi.mocked(runtime.tmdb.collectionDetails).mockImplementation(async id=>{controller.abort(new Error("Closed catalogue"));return {...detail,tmdbId:id};});
    await expect(new CollectionCatalogue(runtime).search("Cancelled",controller.signal)).rejects.toThrow("Closed catalogue");expect(runtime.tmdb.collectionDetails).toHaveBeenCalledTimes(1);
  });
  it("keeps at most10000 cached parts and evicts the oldest detail beyond that weighted boundary",async()=>{
    vi.mocked(runtime.tmdb.collectionDetails).mockImplementation(async id=>({...detail,tmdbId:id,parts:Array.from({length:id==="300"?1:5000},(_,i)=>({tmdbId:String(i+1),title:`Part ${i}`,year:null,posterUrl:null}))}));
    const catalogue=new CollectionCatalogue(runtime);await catalogue.detail("100");await catalogue.detail("200");await catalogue.detail("100");expect(runtime.tmdb.collectionDetails).toHaveBeenCalledTimes(2);
    await catalogue.detail("300");await catalogue.detail("200");expect(runtime.tmdb.collectionDetails).toHaveBeenCalledTimes(3);await catalogue.detail("100");expect(runtime.tmdb.collectionDetails).toHaveBeenCalledTimes(4);
  });
  it("creates only the chosen canonical collection, idempotently, with no refresh or film jobs",async()=>{
    const input={tmdbId:"100",expectedCatalogueRevision:catalogueRevision(detail),operationId:randomUUID()},first=await post("/collections/catalogue/add-reviewed",input);expect(first.statusCode,first.body).toBe(200);
    expect((await post("/collections/catalogue/add-reviewed",input)).json()).toEqual(first.json());expect(await db().selectFrom("media_collections").select(["monitored","monitor_mode"]).execute()).toEqual([{monitored:0,monitor_mode:"none"}]);expect(await db().selectFrom("movies").select("identity_id").execute()).toEqual([]);expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);
  });
  it("separates all five real registration states and preserves any-edition recorded presence",async()=>{
    const movies=new MovieRepository(db()),aliases=new IdentityRepository(db()),id=await collection();
    for(const [tmdbId,monitored] of [["2",false],["3",true],["4",false]] as const){const movie=await movies.create({title:`Existing ${tmdbId}`,monitored,representationProfileId:profileId});await aliases.setExternalAlias(movie,{provider:"tmdb",namespace:"movie",value:tmdbId});if(tmdbId==="4"){
      const edition=await movies.addEdition(movie,"Alternate"),at=nowIso(),fileId=randomUUID();await db().insertInto("file_assets").values({id:fileId,path:"/recorded/alternate.mkv",size_bytes:10,mtime:null,media_info:null,discovered_at:at,verified_at:at,missing_since:null,created_at:at,updated_at:at,device_id:null,inode:null,link_count:null,quick_hash:null,import_quality:null,post_processing_until:null}).execute();await movies.attachFile(edition,fileId);
    }}
    for(let i=0;i<2;i++){const movie=await movies.create({title:"Conflict"});await aliases.setExternalAlias(movie,{provider:"tmdb",namespace:"movie",value:"5"});}
    const result=await review(id);expect(result.items.map((row:{state:string})=>row.state)).toEqual(["not_registered","registered_unmonitored","registered_monitored_no_recorded_file","registered_with_recorded_file","unknown"]);expect(result.items[3]).toMatchObject({monitored:false,hasRecordedFile:true});
  });
  it("binds IMDb-existing/TMDB-new to a separate Follow review without duplicate or setup takeover",async()=>{
    const id=await collection(),movie=await new MovieRepository(db()).create({title:"IMDb owned",monitored:false,representationProfileId:profileId});await new IdentityRepository(db()).setExternalAlias(movie,{provider:"imdb",namespace:"movie",value:"tt12345"});
    vi.mocked(runtime.tmdb.collectionMovieIdentity).mockImplementation(async tmdbId=>({imdbId:tmdbId==="1"?"tt12345":null,complete:true}));
    const before=await db().selectFrom("movies").selectAll().where("identity_id","=",movie).executeTakeFirstOrThrow(),page=await review(id),row=page.items[0];expect(row).toMatchObject({movieId:movie,state:"registered_unmonitored"});
    const body={tmdbId:"1",expectedCollectionRevision:page.collectionRevision,expectedPartRevision:row.revision,operationId:randomUUID()};const receipt=await post(`/collections/${id}/members/add-reviewed`,body);expect(receipt.statusCode,receipt.body).toBe(200);expect(receipt.json()).toMatchObject({action:"followed",movieId:movie,enrichment:"not_needed"});
    expect((await db().selectFrom("movies").selectAll().execute())).toHaveLength(1);const after=await db().selectFrom("movies").selectAll().where("identity_id","=",movie).executeTakeFirstOrThrow();expect(after.representation_profile_id).toBe(before.representation_profile_id);expect(after.monitored).toBe(1);expect(await db().selectFrom("resource_tags").selectAll().execute()).toEqual([]);expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);
  });
  it("requires the normal editor for existing unusable setup and never takes over config or tags",async()=>{
    const id=await collection(),movie=await new MovieRepository(db()).create({title:"Needs setup",monitored:false});await new IdentityRepository(db()).setExternalAlias(movie,{provider:"tmdb",namespace:"movie",value:"1"});const page=await review(id),row=page.items[0];expect(row.setup).toBe("needs_review");
    const before=await db().selectFrom("movies").selectAll().where("identity_id","=",movie).executeTakeFirstOrThrow(),result=await post(`/collections/${id}/members/add-reviewed`,{tmdbId:"1",expectedCollectionRevision:page.collectionRevision,expectedPartRevision:row.revision,operationId:randomUUID()});expect(result.statusCode).toBe(409);expect(await db().selectFrom("movies").selectAll().where("identity_id","=",movie).executeTakeFirstOrThrow()).toEqual(before);expect(await db().selectFrom("resource_tags").selectAll().execute()).toEqual([]);
  });
  it("adds through canonical Add, queues enrichment only and rejects stale state or Observe",async()=>{
    const id=await collection(),page=await review(id),body={tmdbId:"1",expectedCollectionRevision:page.collectionRevision,expectedPartRevision:page.items[0].revision,operationId:randomUUID(),setup};
    await runtime.mode.setObserve(true);expect((await post(`/collections/${id}/members/add-reviewed`,body)).statusCode).toBe(503);await runtime.mode.setObserve(false);
    const result=await post(`/collections/${id}/members/add-reviewed`,body);expect(result.statusCode,result.body).toBe(200);expect(result.json()).toMatchObject({action:"added",enrichment:"queued"});expect((await post(`/collections/${id}/members/add-reviewed`,body)).json()).toEqual(result.json());
    expect((await db().selectFrom("jobs").select("type").execute()).map(job=>job.type)).toEqual(["library.enrich"]);
    expect((await post(`/collections/${id}/members/add-reviewed`,{...body,tmdbId:"2",expectedPartRevision:page.items[1].revision,operationId:randomUUID()})).statusCode).toBe(409);
  });
  it("keeps missing provider identity evidence unknown and rejects current role revocation without writes",async()=>{
    const id=await collection();vi.mocked(runtime.tmdb.collectionMovieIdentity).mockRejectedValue(new Error("Provider evidence unavailable"));
    const page=await review(id);expect(page.items[0].state).toBe("unknown");expect((await post(`/collections/${id}/members/add-reviewed`,{tmdbId:"1",expectedCollectionRevision:page.collectionRevision,expectedPartRevision:page.items[0].revision,operationId:randomUUID(),setup})).statusCode).toBe(409);
    const authorize=runtime.authorizeDatabaseMutation.bind(runtime);vi.spyOn(runtime,"authorizeDatabaseMutation").mockImplementation(async(trx,operation)=>{const grant=await authorize(trx,operation);if(operation==="collections.catalogue.add")await trx.updateTable("users").set({role:"operator"}).where("username","=","admin").execute();return grant;});
    expect((await post("/collections/catalogue/add-reviewed",{tmdbId:detail.tmdbId,expectedCatalogueRevision:catalogueRevision(detail),operationId:randomUUID()})).statusCode).toBe(403);expect(await db().selectFrom("movies").select("identity_id").execute()).toEqual([]);expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);
  });
  it("rejects a formerly new part if an IMDb-only owner appeared after review (SQLite race boundary)",async()=>{
    const id=await collection(),evidence:CollectionIdentityEvidence=new Map([["1",{imdbId:"tt9988",complete:true}]]),before=await reviewCollectionMembers(db(),id,detail,evidence),movie=await new MovieRepository(db()).create({title:"Concurrent IMDb owner",monitored:false,representationProfileId:profileId});await new IdentityRepository(db()).setExternalAlias(movie,{provider:"imdb",namespace:"movie",value:"tt9988"});
    await expect(applyCollectionMember(db(),runtime.engine,id,detail,evidence,{tmdbId:"1",expectedCollectionRevision:before.collectionRevision,expectedPartRevision:before.items[0]!.revision,operationId:randomUUID(),setup},"fixture",async()=>{})).rejects.toThrow(/changed/);expect((await db().selectFrom("movies").selectAll().execute())).toHaveLength(1);expect((await db().selectFrom("movies").select("monitored").where("identity_id","=",movie).executeTakeFirstOrThrow()).monitored).toBe(0);
  });
  if(name==="postgres")it("holds the PG alias INSERT-gap fence until the final authority check",async()=>{
    expect(isPostgresDb(db())).toBe(true);const id=await collection(),evidence:CollectionIdentityEvidence=new Map([["1",{imdbId:null,complete:true}]]),page=await reviewCollectionMembers(db(),id,detail,evidence);let calls=0;
    await applyCollectionMember(db(),runtime.engine,id,detail,evidence,{tmdbId:"1",expectedCollectionRevision:page.collectionRevision,expectedPartRevision:page.items[0]!.revision,operationId:randomUUID(),setup},"fixture",async()=>{if(++calls===2)await expect(db().transaction().execute(async other=>{await sql`lock table external_aliases in row exclusive mode nowait`.execute(other);})).rejects.toMatchObject({code:"55P03"});});expect(calls).toBe(2);
  });
});
