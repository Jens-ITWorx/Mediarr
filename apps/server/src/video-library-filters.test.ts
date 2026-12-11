import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { FastifyRequest, FastifyReply } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository, FileAssetRepository, MetadataRepository, RootFolderRepository, RepresentationProfileRepository, MovieRepresentationRepository, EpisodeRepresentationRepository, IdentityRepository } from "@mediarr/domain";
import { requestSchema_2add62fb0b, videoLibraryFacetPageSchema, type VideoLibraryFacetPage, type VideoLibraryJumpIndex, type VideoLibraryJumpResult } from "@mediarr/contracts/requests/library";
import { buildApp } from "./app.js";
import { containingRoot } from "./routes/library.js";
import { createRuntime } from "./services/runtime.js";
import { videoLibraryFilterPredicate, videoLibraryVisibilityPredicate, readVideoLibraryFacet, readRootFolderTitleCounts, withVideoLibraryRead, type VideoLibraryFilters } from "./services/videoLibraryFilters.js";
import * as access from "./services/videoComparisonAccess.js";
import * as cards from "./services/videoLibraryCards.js";

const gate=()=>{let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return{promise,release};};
describe("video library filter contracts",()=>{
  it("validates exact known families, decade bounds, bounded legacy IDs and strict narrowing flags",()=>{
    expect(requestSchema_2add62fb0b.parse({genre:" Drama ",decade:"1980",rootFolderId:"legacy-root",representationProfileId:"old-profile",publicOnly:"1"})).toMatchObject({genre:"Drama",decade:1980,publicOnly:true});
    for(const bad of [{decade:1981},{decade:1890},{decade:2100},{genre:""},{genre:"x".repeat(121)},{facetLimit:101},{facetOffset:-1},{publicOnly:"true"}])expect(requestSchema_2add62fb0b.safeParse(bad).success).toBe(false);
  });
  it("facet pagination never silently claims completion or accepts duplicate values",()=>{
    const page={family:"genre",items:[{value:"Drama",label:"Drama",count:2}],total:2,offset:0,limit:1,nextOffset:1};expect(videoLibraryFacetPageSchema.parse(page)).toEqual(page);
    expect(videoLibraryFacetPageSchema.safeParse({...page,nextOffset:null}).success).toBe(false);expect(videoLibraryFacetPageSchema.safeParse({...page,items:[],nextOffset:0}).success).toBe(false);expect(videoLibraryFacetPageSchema.safeParse({...page,items:[...page.items,...page.items],limit:2,nextOffset:null}).success).toBe(false);
  });
  it("current column root normalization handles POSIX/drive roots and literal path boundaries",()=>{
    expect(containingRoot("/movie.mkv",["/"])).toBe("/");expect(containingRoot("C:\\Movies\\A.mkv",["C:/","C:/Movies/"])).toBe("C:/Movies/");expect(containingRoot("/media/Movies2/A.mkv",["/media/Movies"])).toBeNull();expect(containingRoot("/media/100xxdone/A.mkv",["/media/100%_done"])).toBeNull();expect(containingRoot("c:/Movies/A.mkv",["C:/Movies"])).toBeNull();
  });
});

describe.each(await testDialects())("FS005/006/007 recorded video library filters [$name]",({create})=>{
  async function fixture(kind:"movie"|"series"="movie"){
    const ctx=await create(),db=ctx.handle.db,dir=mkdtempSync(path.join(tmpdir(),"mediarr-video-filters-")),config=loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:dir,MEDIARR_LOG_LEVEL:"error"});
    const runtime=createRuntime(db,{dataDir:dir,appConfig:config}),app=await buildApp({config,dbHandle:ctx.handle,runtime,webDistDir:path.join(dir,"no-dist")});
    const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"video-filter-fixture-password"}});expect(setup.statusCode,setup.body).toBe(200);
    const cookie=`mediarr_session=${setup.cookies.find(item=>item.name==="mediarr_session")!.value}`,actor=await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    let episodeNumber=0;
    const movies=new MovieRepository(db),series=new SeriesRepository(db),table=kind==="movie"?"movies":"series",endpoint=`/api/v1/${table}`;
    async function item(title:string,year?:number,monitored=true){return kind==="movie"?movies.create({title,...(year!==undefined?{year}:{}),monitored}):series.create({title,...(year!==undefined?{year}:{}),monitored});}
    async function genre(id:string,value:unknown){await new MetadataRepository(db).setField(id,"genres",value,{provider:"manual",confidence:1});}
    async function root(value:string,domain:string=kind){return new RootFolderRepository(db).create({domain,path:value,label:value});}
    async function profile(name:string,isDefault=false){return new RepresentationProfileRepository(db).create({domain:kind,name,isDefault,slots:[{key:"main",label:"Main",clientTag:"hd",qualityProfileId:null,rootFolderId:null,required:true}]});}
    async function assign(id:string,profileId:string|null){await db.updateTable(table).set({representation_profile_id:profileId}).where("identity_id","=",id).execute();}
    async function attach(id:string,filePath:string,options:{representation?:boolean;alternate?:boolean;missing?:boolean;assetId?:string}={}){
      const asset=options.assetId?{id:options.assetId}:await new FileAssetRepository(db).upsertByPath({path:filePath,sizeBytes:100,importQuality:"WEBDL-1080p"});
      if(options.missing)await new FileAssetRepository(db).markMissing(asset.id);
      if(kind==="movie"){
        const edition=options.alternate?await movies.addEdition(id,`Alternate ${randomUUID()}`):(await db.selectFrom("movie_editions").select("id").where("movie_identity_id","=",id).where("is_default","=",1).executeTakeFirstOrThrow()).id;
        if(options.representation){const reps=new MovieRepresentationRepository(db),rep=await reps.ensureSlot({editionId:edition,slotKey:randomUUID()});await reps.attachFile(rep,asset.id);}else await movies.attachFile(edition,asset.id);
      }else{
        const season=await db.selectFrom("seasons").select("id").where("series_identity_id","=",id).where("season_number","=",1).executeTakeFirst();
        if(!season)await series.addSeason(id,1);
        const episode=await series.addEpisode(id,{seasonNumber:1,episodeNumber:++episodeNumber,airDate:"2020-01-01"});
        if(options.representation){const reps=new EpisodeRepresentationRepository(db),rep=await reps.ensureSlot({episodeIdentityId:episode,slotKey:randomUUID()});await reps.attachFile(rep,asset.id);}else await series.mapFileToEpisodes(asset.id,[episode]);
      }
      return asset.id;
    }
    async function privateAsset(assetId:string){const identity=await new IdentityRepository(db).create("scene");await db.insertInto("adult_scenes").values({identity_id:identity,title:"Private owner",studio:null,site:null,release_date:null,performers:null,monitored:1,file_asset_id:assetId}).execute();}
    async function get(query:Record<string,string|number>={}){return app.inject({url:`${endpoint}?${new URLSearchParams(Object.entries(query).map(([key,value]):[string,string]=>[key,String(value)]))}`,headers:{cookie}});}
    async function list(query:Record<string,string|number>={}){const response=await get(query);expect(response.statusCode,response.body).toBe(200);return response.json<{offset:number;limit:number;jumpIndex?:VideoLibraryJumpIndex;jump?:VideoLibraryJumpResult;movies?:{id:string;path?:string|null}[];series?:{id:string}[];total:number;filteredTotal:number;filteredSizeBytes:number;filterCounts:Record<string,number>;facets:Record<"genre"|"decade"|"root"|"profile",VideoLibraryFacetPage>;qualityBuckets?:Record<string,number>}>();}
    async function facet(family:string,query:Record<string,string|number>={}){const response=await get({facetFamily:family,...query});expect(response.statusCode,response.body).toBe(200);return videoLibraryFacetPageSchema.parse(response.json());}
    async function pureIds(filters:VideoLibraryFilters={},adult=false){return(await db.selectFrom(table).select("identity_id").where(videoLibraryFilterPredicate(db,kind,filters,adult)).orderBy("identity_id").execute()).map(row=>row.identity_id);}
    return{db,app,runtime,actor,cookie,kind,table,endpoint,item,genre,root,profile,assign,attach,privateAsset,get,list,facet,pureIds,async close(){vi.restoreAllMocks();await runtime.stop();await app.close();await ctx.cleanup();rmSync(dir,{recursive:true,force:true});}};
  }

  for(const kind of ["movie","series"] as const){
    it(`${kind}: every family ANDs before pagination and counts/bytes, not the loaded page`,async()=>{
      const f=await fixture(kind);try{
        const root=await f.root("/fixture/main"),profile=await f.profile("Chosen");const ids=[];
        for(let i=0;i<6;i++){const id=await f.item(`Title ${i}`,1982+i);await f.genre(id,["Drama"]);await f.assign(id,profile);await f.attach(id,`/fixture/main/${i}.mkv`);ids.push(id);}
        const other=await f.item("Other",1992);await f.genre(other,["Comedy"]);await f.attach(other,"/fixture/other/A.mkv");
        const query={genre:"Drama",decade:1980,rootFolderId:root,representationProfileId:profile,limit:2};const first=await f.list({...query,includeFacets:1}),next=await f.list({...query,offset:2});
        expect(first.filteredTotal).toBe(6);expect(first.total).toBe(7);expect(first.filteredSizeBytes).toBe(600);expect(first[kind==="movie"?"movies":"series"]).toHaveLength(2);expect(next.filteredTotal).toBe(6);expect(first.filterCounts.monitored).toBe(6);expect(first.facets.genre.items).toContainEqual({value:"Drama",label:"Drama",count:6});
      }finally{await f.close();}
    });
    it(`${kind}: facets exclude only their own family while preserving title/state/other filters`,async()=>{
      const f=await fixture(kind);try{
        const profile=await f.profile("Selected"),root=await f.root("/fixture/main");
        for(const [title,genre,year,monitored]of[["Needle A","Drama",1989,true],["Needle B","Comedy",1982,true],["Needle C","Drama",1990,true],["Needle D","Drama",1983,false],["Other title","Drama",1984,true]]as const){const id=await f.item(title,year,monitored);await f.genre(id,[genre]);await f.assign(id,profile);await f.attach(id,`/fixture/main/${title}.mkv`);}
        const shared={q:"Needle",filter:"monitored",genre:"Drama",decade:1980,rootFolderId:root,representationProfileId:profile};const genre=await f.facet("genre",shared),decade=await f.facet("decade",shared);
        expect(genre.items).toEqual([{value:"Comedy",label:"Comedy",count:1},{value:"Drama",label:"Drama",count:1}]);expect(decade.items).toEqual([{value:"1980",label:"1980",count:1},{value:"1990",label:"1990",count:1}]);expect((await f.list(shared)).filteredTotal).toBe(1);
      }finally{await f.close();}
    });
    it(`${kind}: genres are exact stored strings, duplicates count once, malformed/nonstring facts stay unknown`,async()=>{
      const f=await fixture(kind);try{
        const exact=await f.item("Exact"),lower=await f.item("Lower"),malformed=await f.item("Malformed"),mixed=await f.item("Mixed"),empty=await f.item("No year");await f.genre(exact,["Drama","Drama","Science Fiction"]);await f.genre(lower,["drama"]);await f.genre(malformed,["Drama"]);await f.db.updateTable("metadata_fields").set({value:"{"}).where("identity_id","=",malformed).where("field","=","genres").execute();await f.genre(mixed,["Drama"]);await f.db.updateTable("metadata_fields").set({value:JSON.stringify(["Drama",17])}).where("identity_id","=",mixed).where("field","=","genres").execute();await f.genre(empty,[]);
        expect(await f.pureIds({genre:"Drama"})).toEqual([exact]);const genres=await f.facet("genre");expect(genres.items).toHaveLength(3);expect(genres.items).toEqual(expect.arrayContaining([{value:"Drama",label:"Drama",count:1},{value:"Science Fiction",label:"Science Fiction",count:1},{value:"drama",label:"drama",count:1}]));expect(await f.pureIds({decade:1980})).toEqual([]);
      }finally{await f.close();}
    });
    it(`${kind}: every JS-trim whitespace edge stays unknown instead of returning an unselectable genre`,async()=>{
      const f=await fixture(kind);try{
        const canonical=await f.item("Canonical genre"),internal=await f.item("Internal whitespace");await f.genre(canonical,["Drama"]);await f.genre(internal,["Science\tFiction"]);
        const whitespace="\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
        for(const character of whitespace){const wrapped=`${character}Drama${character}`;expect(requestSchema_2add62fb0b.parse({genre:wrapped}).genre).toBe("Drama");const id=await f.item(`Untrimmed ${character.codePointAt(0)}`);await f.genre(id,[wrapped]);}
        const facet=await f.facet("genre");expect(facet.items).toHaveLength(2);expect(facet.items.map(item=>item.value).sort()).toEqual(["Drama","Science\tFiction"].sort());expect(await f.pureIds({genre:"Drama"})).toEqual([canonical]);expect(await f.pureIds({genre:"Science\tFiction"})).toEqual([internal]);
        expect((await f.list({genre:"\tDrama\u00a0"})).filteredTotal).toBe(1);
      }finally{await f.close();}
    });
    it(`${kind}: physical roots use longest registered boundaries, missing stays out, duplicate paths are honest aliases`,async()=>{
      const f=await fixture(kind);try{
        const main=await f.root("/media"),nested=await f.root("/media/Movies/"),alias=await f.root("/media/Movies///"),otherDomain=await f.root("/media/Movies/",kind==="movie"?"series":"movie"),id=await f.item("Nested"),sibling=await f.item("Boundary"),missing=await f.item("Missing"),fileless=await f.item("Fileless");
        const shared=await f.attach(id,"/media/Movies/A.mkv");await f.attach(id,"/media/Movies/A.mkv",{assetId:shared,representation:true});await f.attach(sibling,"/media/Movies2/B.mkv");await f.attach(missing,"/media/Movies/Missing.mkv",{missing:true});
        expect(await f.pureIds({rootFolderId:nested})).toEqual([id]);expect(await f.pureIds({rootFolderId:alias})).toEqual([id]);expect(await f.pureIds({rootFolderId:main})).toEqual([sibling]);expect(await f.pureIds({rootFolderId:otherDomain})).toEqual([]);const roots=await f.facet("root");expect(roots.items.map(item=>[item.value,item.count])).toEqual(expect.arrayContaining([[nested,1],[alias,1],[main,1]]));expect(roots.items).toHaveLength(3);expect(roots.items.some(item=>item.value===fileless)).toBe(false);
      }finally{await f.close();}
    });
    it(`${kind}: literal percent/underscore, Windows separators/drive root, POSIX root and case are not LIKE patterns`,async()=>{
      const f=await fixture(kind);try{
        const unix=await f.root("/"),wild=await f.root("/100%_done"),windows=await f.root("C:\\Videos\\"),drive=await f.root("C:/");const a=await f.item("Literal"),b=await f.item("Wildcard impostor"),c=await f.item("Windows"),d=await f.item("Drive"),e=await f.item("Case");await f.attach(a,"/100%_done/A.mkv");await f.attach(b,"/100XXdone/B.mkv");await f.attach(c,"C:/Videos/C.mkv");await f.attach(d,"C:/Other/D.mkv");await f.attach(e,"c:/Videos/E.mkv");
        expect(await f.pureIds({rootFolderId:wild})).toEqual([a]);expect(await f.pureIds({rootFolderId:unix})).toEqual([b]);expect(await f.pureIds({rootFolderId:windows})).toEqual([c]);expect(await f.pureIds({rootFolderId:drive})).toEqual([d]);expect((await f.facet("root",{facetSearch:"%_"})).items).toEqual([{value:wild,label:"/100%_done",count:1}]);expect((await f.facet("root",{facetSearch:"%_"})).items).toEqual([{value:wild,label:"/100%_done",count:1}]);
      }finally{await f.close();}
    });
    it(`${kind}: effective explicit/inherited version setup, not quality profile, and no broken-explicit fallback`,async()=>{
      const f=await fixture(kind);try{
        const inherited=await f.profile("Default",true),explicit=await f.profile("Explicit"),a=await f.item("Inherited"),b=await f.item("Explicit"),c=await f.item("Unknown explicit");await f.assign(b,explicit);await f.assign(c,explicit);await f.db.updateTable("representation_profiles").set({domain:kind==="movie"?"series":"movie"}).where("id","=",explicit).execute();
        expect(await f.pureIds({representationProfileId:inherited})).toEqual([a]);expect(await f.pureIds({representationProfileId:explicit})).toEqual([]);await f.db.updateTable("representation_profiles").set({domain:kind}).where("id","=",explicit).execute();expect(await f.pureIds({representationProfileId:explicit})).toEqual([b,c].sort());expect((await f.facet("profile")).items).toEqual(expect.arrayContaining([{value:inherited,label:"Default",count:1},{value:explicit,label:"Explicit",count:2}]));
      }finally{await f.close();}
    });
    it(`${kind}: ambiguous default profiles stay unknown while explicit assignments retain their own ID`,async()=>{
      const f=await fixture(kind);try{
        const first=await f.profile("First default",true),second=await f.profile("Second default"),inherited=await f.item("Inherited"),explicit=await f.item("Explicit");await f.assign(explicit,first);await f.db.updateTable("representation_profiles").set({is_default:1}).where("id","=",second).execute();
        expect(await f.pureIds({representationProfileId:first})).toEqual([explicit]);expect(await f.pureIds({representationProfileId:second})).toEqual([]);expect((await f.facet("profile")).items).toEqual([{value:first,label:"First default",count:1}]);
        if(kind==="movie"){const result=await f.list();expect(result.movies?.find(row=>row.id===inherited)).toMatchObject({profileName:null});expect(result.movies?.find(row=>row.id===explicit)).toMatchObject({profileName:"First default"});}
      }finally{await f.close();}
    });
    it(`${kind}: every facet value is reachable beyond100 via honest pagination/search; facet reads never project cards`,async()=>{
      const f=await fixture(kind);try{
        const id=await f.item("Many genres");await f.genre(id,Array.from({length:105},(_,i)=>`Genre ${String(i).padStart(3,"0")}`));const projection=vi.spyOn(cards,"projectVideoLibraryCards").mockRejectedValue(new Error("Facet-only must not hydrate cards"));
        const first=await f.facet("genre"),last=await f.facet("genre",{facetOffset:100}),search=await f.facet("genre",{facetSearch:"104"});expect(first).toMatchObject({total:105,nextOffset:100});expect(first.items).toHaveLength(100);expect(last).toMatchObject({total:105,nextOffset:null});expect(last.items).toHaveLength(5);expect(search.items).toEqual([{value:"Genre 104",label:"Genre 104",count:1}]);expect(projection).not.toHaveBeenCalled();
      }finally{await f.close();}
    });
    it(`${kind}: publicOnly narrows newly granted Adult permission across rows, facets and global counts`,async()=>{
      const f=await fixture(kind);try{
        const root=await f.root("/fixture/private"),publicId=await f.item("Public",1980),privateId=await f.item("Shared private",1990);await f.genre(publicId,["PublicGenre"]);await f.genre(privateId,["PrivateGenre"]);await f.attach(publicId,"/fixture/public/A.mkv");const asset=await f.attach(privateId,"/fixture/private/B.mkv");await f.privateAsset(asset);
        await f.db.insertInto("app_settings").values({key:"adult.enabled",value:"1",updated_at:nowIso()}).onConflict(c=>c.column("key").doUpdateSet({value:"1"})).execute();await f.db.insertInto("user_permissions").values({user_id:f.actor.id,permission:"adult",granted_by:null,granted_at:nowIso()}).execute();
        const broad=await f.list({includeFacets:1}),narrow=await f.list({includeFacets:1,publicOnly:1});expect(broad.total).toBe(2);expect(narrow.total).toBe(1);expect(narrow.filteredTotal).toBe(1);expect(narrow[kind==="movie"?"movies":"series"]?.map(row=>row.id)).toEqual([publicId]);expect(narrow.facets.genre.items).toEqual([{value:"PublicGenre",label:"PublicGenre",count:1}]);expect(narrow.facets.root.items.some(item=>item.value===root)).toBe(false);if(kind==="movie")expect(narrow.qualityBuckets?.["1080p"]).toBe(1);
      }finally{await f.close();}
    });
    it(`${kind}: position jumps use the exact filtered order, aligned pages and complete counts`, async () => {
      const f = await fixture(kind);
      try {
        const root = await f.root("/fixture/jump"), profile = await f.profile("Jump setup");
        const ids: string[] = [];
        for (const title of ["A one", "A two", "B one", "C one", "C two"]) {
          const id = await f.item(title, 1985); ids.push(id);
          await f.genre(id, ["Drama"]); await f.assign(id, profile); await f.attach(id, `/fixture/jump/${id}.mkv`);
        }
        const outside = await f.item("C excluded", 1995); await f.genre(outside, ["Comedy"]);
        const query = { genre: "Drama", decade: 1980, rootFolderId: root, representationProfileId: profile, filter: "monitored", sort: "title", limit: 2, includeFacets: 1, includeJumpIndex: 1 };
        const page = await f.list({ ...query, jumpLetter: "C" });
        expect(page.filteredTotal).toBe(5); expect(page.total).toBe(6); expect(page.offset).toBe(2);
        expect(page.jump).toEqual({ state: "positioned", kind: "letter", token: "C", offset: 2, firstOffset: 3, targetId: ids[3], count: 2 });
        expect(page[kind === "movie" ? "movies" : "series"]?.map(row => row.id)).toEqual([ids[2], ids[3]]);
        expect(page.jumpIndex).toMatchObject({ state: "ready", kind: "letter", total: 5, complete: true });
        expect(page.facets.genre.items.some(item => item.value === "Drama")).toBe(true);
        const prior = await f.list({ ...query, includeFacets: 0, includeJumpIndex: 0, offset: 0 });
        expect(prior.offset).toBe(0); expect(prior.jump).toBeUndefined(); expect(prior.jumpIndex).toBeUndefined();
        expect(prior[kind === "movie" ? "movies" : "series"]?.map(row => row.id)).toEqual(ids.slice(0, 2));
        const alone = await f.list({ sort: "title", jumpLetter: "C", limit: 2 });
        expect(alone.jump?.state).toBe("positioned"); expect(alone.jumpIndex).toBeUndefined();
        const years = await f.list({ sort: "year", includeJumpIndex: 1 });
        expect(years.jumpIndex).toMatchObject({ state: "ready", kind: "decade", sort: "year" });
        const mismatch = await f.list({ sort: "year", jumpLetter: "C", includeJumpIndex: 1 });
        expect(mismatch.jump).toMatchObject({ state: "unsupported", offset: 0, targetId: null });
        const absent = await f.list({ sort: "title", jumpLetter: "Z", includeJumpIndex: 1 });
        expect(absent.jump).toMatchObject({ state: "unavailable", offset: 0, count: 0, targetId: null });
      } finally { await f.close(); }
    });
    it(`${kind}: private target identities never enter public position metadata after an Adult grant`, async () => {
      const f = await fixture(kind);
      try {
        const visible = await f.item("Alpha public", 1980), hidden = await f.item("Zulu private", 1990);
        const asset = await f.attach(hidden, "/fixture/jump-private/Z.mkv"); await f.privateAsset(asset);
        await f.db.insertInto("app_settings").values({ key: "adult.enabled", value: "1", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "1" })).execute();
        await f.db.insertInto("user_permissions").values({ user_id: f.actor.id, permission: "adult", granted_by: null, granted_at: nowIso() }).execute();
        expect((await f.list({ sort: "title", includeJumpIndex: 1, jumpLetter: "Z" })).jump?.targetId).toBe(hidden);
        const narrow = await f.list({ sort: "title", publicOnly: 1, includeJumpIndex: 1, jumpLetter: "Z" });
        expect(narrow.jump).toMatchObject({ state: "unavailable", count: 0, targetId: null });
        expect(narrow.jumpIndex).toMatchObject({ state: "ready", total: 1, buckets: [{ token: "A", targetId: visible, count: 1 }] });
        expect(JSON.stringify(narrow)).not.toContain(hidden);
        const years = await f.list({ sort: "year", publicOnly: 1, includeJumpIndex: 1 });
        expect(years.jumpIndex).toMatchObject({ state: "ready", kind: "decade", total: 1, buckets: [{ token: "1980", targetId: visible }] });
      } finally { await f.close(); }
    });
    it(`${kind}: private shared representation-only ownership cannot leak through any public facet or normal row`,async()=>{
      const f=await fixture(kind);try{const id=await f.item("Private representation",1980),root=await f.root("/fixture/private");await f.genre(id,["Private"]);const asset=await f.attach(id,"/fixture/private/A.mkv",{representation:true});await f.privateAsset(asset);expect((await f.list({includeFacets:1,publicOnly:1})).total).toBe(0);expect((await f.facet("root",{rootFolderId:root,publicOnly:1})).items).toEqual([]);expect(await f.pureIds({},false)).toEqual([]);}finally{await f.close();}
    });
  }

  it("Movie alternate-edition and representation-only current files contribute roots without duplicate title counts",async()=>{
    const f=await fixture();try{const root=await f.root("/fixture/alternate"),id=await f.item("Alternate");const asset=await f.attach(id,"/fixture/alternate/A.mkv",{alternate:true});await f.attach(id,"/fixture/alternate/A.mkv",{assetId:asset,alternate:true,representation:true});expect(await f.pureIds({rootFolderId:root})).toEqual([id]);expect((await f.facet("root")).items).toEqual([{value:root,label:"/fixture/alternate",count:1}]);}finally{await f.close();}
  });
  it("signed viewer reads remain allowed; a role change after snapshot prevents stale delivery",async()=>{
    const f=await fixture(),entered=gate(),held=gate();try{
      await f.item("Visible");await f.db.updateTable("users").set({role:"user"}).where("id","=",f.actor.id).execute();expect((await f.list()).total).toBe(1);
      const original=access.currentVideoComparisonScope;let calls=0;vi.spyOn(access,"currentVideoComparisonScope").mockImplementation(async(...args)=>{if(++calls===2){entered.release();await held.promise;}return original(...args);});const pending=Promise.resolve(f.get({facetFamily:"genre"}));await entered.promise;await f.db.updateTable("users").set({role:"operator"}).where("id","=",f.actor.id).execute();held.release();expect((await pending).statusCode).toBe(403);
    }finally{held.release();await f.close();}
  },30_000);
  it("facet SQL hydrates bounded values/rows and performs no writes or aggregate parent loads",async()=>{
    const f=await fixture();try{
      const id=await f.item("Recorded",1980);await f.genre(id,["Drama"]);const queries:string[]=[];const db=f.db.withPlugin({transformQuery:({node})=>{queries.push(node.kind==="RawNode"?`RawNode:${(node as{sqlFragments:readonly string[]}).sqlFragments[0]}`:node.kind);return node;},transformResult:async({result})=>{expect(result.rows.length).toBeLessThanOrEqual(100);return result;}});
      vi.spyOn(MovieRepository.prototype,"get").mockRejectedValue(new Error("No aggregate Movie"));vi.spyOn(SeriesRepository.prototype,"get").mockRejectedValue(new Error("No aggregate Series"));const parents=sql<{identity_id:string}>`${db.selectFrom("movies").select("identity_id").where(videoLibraryVisibilityPredicate("movie",false))}`;expect((await readVideoLibraryFacet(db,"movie","genre",parents,{facetOffset:0,facetLimit:100},false)).items).toEqual([{value:"Drama",label:"Drama",count:1}]);expect(queries.every(kind=>kind==="SelectQueryNode"||/^RawNode:\s*select\b/i.test(kind))).toBe(true);
    }finally{await f.close();}
  });
  it("abort fences prevent later SQL hydration after the held query returns, without claiming driver cancellation",async()=>{
    const f=await fixture(),entered=gate(),held=gate();try{
      vi.spyOn(access,"currentVideoComparisonScope").mockResolvedValue({key:"unit-cancellation-scope",adult:false});const raw=Object.assign(new EventEmitter(),{aborted:false}),replyRaw=Object.assign(new EventEmitter(),{writableEnded:false,destroyed:false});let queries=0,results=0;
      const db=f.db.withPlugin({transformQuery:({node})=>{queries++;return node;},transformResult:async({result})=>{if(++results===1){entered.release();await held.promise;}return result;}});
      const pending=withVideoLibraryRead({raw}as unknown as FastifyRequest,{raw:replyRaw}as unknown as FastifyReply,db,true,async trx=>{await trx.selectFrom("movies").select("identity_id").limit(1).execute();await trx.selectFrom("series").select("identity_id").limit(1).execute();});const rejected=expect(pending).rejects.toThrow();await entered.promise;const before=queries;raw.emit("aborted");held.release();await rejected;expect(queries).toBe(before);
    }finally{held.release();await f.close();}
  });
  for(const kind of ["movie","series"] as const)it(`FE115 ${kind}: exact year and subtitle presence/absence from the subtitle inventory`,async()=>{
    const f=await fixture(kind);
    try{
      const dutch=await f.item("Dutch subs",2024),plain=await f.item("No subs",2024),older=await f.item("Older",2019),empty=await f.item("No file",2024);
      const dutchAsset=await f.attach(dutch,`/synthetic/${randomUUID()}.mkv`);await f.attach(plain,`/synthetic/${randomUUID()}.mkv`);await f.attach(older,`/synthetic/${randomUUID()}.mkv`);
      await f.db.insertInto("subtitle_artifacts").values({id:randomUUID(),media_file_asset_id:dutchAsset,language:"dut",forced:0,hearing_impaired:0,kind:"embedded",origin:"original",parent_artifact_id:null,path:null,stream_index:2,provider:null,score:null,format:null,superseded_at:null,created_at:nowIso()}).execute();
      const ids=async(query:Record<string,string|number>)=>((await f.list(query))[kind==="movie"?"movies":"series"]??[]).map(row=>row.id).sort();
      expect(await ids({year:2024})).toEqual([dutch,plain,empty].sort());
      expect(await ids({subtitle:"nl"})).toEqual([dutch]);
      expect(await ids({subtitle:"-nl",year:2024})).toEqual([plain]); // a title without a present file is not "without subtitles"
      expect(await ids({subtitle:"en"})).toEqual([]);
      expect((await f.get({subtitle:"xx"})).statusCode).toBe(400);
      expect(await f.pureIds({})).toHaveLength(4); // no filter = unchanged
    }finally{await f.close();}
  });

  for(const kind of ["movie","series"] as const){
    it(`${kind}: a root counts the titles whose files are in it, and a fileless title in the root it is set up for`,async()=>{
      const f=await fixture(kind);try{
        const main=await f.root("/library/main"),empty=await f.root("/library/empty"),planned=await f.root("/library/planned");
        // migrated titles: files under the root, no configured root on any representation
        const first=await f.item("First"),second=await f.item("Second");
        await f.attach(first,"/library/main/First/a.mkv");await f.attach(first,"/library/main/First/b.mkv");await f.attach(second,"/library/main/Second/a.mkv");
        // a missing file places nothing; a file outside every root counts nowhere
        const gone=await f.item("Gone");await f.attach(gone,"/library/main/Gone/a.mkv",{missing:true});
        const outside=await f.item("Outside");await f.attach(outside,"/elsewhere/a.mkv");
        // set up for a root without a file yet: counts there; once a file exists, the file decides
        const waiting=await f.item("Waiting"),moved=await f.item("Moved");
        const slotTable=kind==="movie"?"movie_representations":"episode_representations";
        await f.attach(waiting,"/library/main/Waiting/a.mkv",{representation:true,missing:true});
        await f.attach(moved,"/library/main/Moved/a.mkv",{representation:true});
        await f.db.updateTable(slotTable).set({root_folder_id:planned}).execute();
        const counts=await readRootFolderTitleCounts(f.db);
        expect(counts.get(main)).toBe(3); // First, Second, Moved
        expect(counts.get(planned)).toBe(1); // Waiting only: Moved has a file in main
        expect(counts.get(empty)).toBeUndefined();
        const response=await f.app.inject({url:"/api/v1/root-folders",headers:{cookie:f.cookie}});expect(response.statusCode,response.body).toBe(200);
        const rows=response.json<{rootFolders:{id:string;titleCount:number}[]}>().rootFolders;
        expect(Object.fromEntries(rows.filter(row=>[main,empty,planned].includes(row.id)).map(row=>[row.id,row.titleCount]))).toEqual({[main]:3,[empty]:0,[planned]:1});
      }finally{await f.close();}
    });
  }
});
