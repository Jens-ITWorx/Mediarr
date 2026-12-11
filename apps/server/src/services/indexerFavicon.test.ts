import {mkdtemp,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {loadConfig} from "@mediarr/config";
import {buildApp} from "../app.js";
import {createRuntime} from "./runtime.js";
import {SafeHttpClient} from "@mediarr/networking";
import {randomUUID,createHash} from "node:crypto";
import {createCanvas} from "@napi-rs/canvas";
import {afterEach,expect,it,vi} from "vitest";
import {createSqliteTestDb,type TestDbContext} from "@mediarr/database/testing";
import {nowIso} from "@mediarr/database";
import {DefinitionStore,parseStoredIndexerDefinition} from "@mediarr/indexers";
import type {HttpRequester,SafeResponse} from "@mediarr/networking";
import {createIndexerFaviconService,indexerWebsiteOrigin,validateIndexerFavicon} from "./indexerFavicon.js";
let context:TestDbContext|undefined;
afterEach(async()=>{vi.restoreAllMocks();await context?.cleanup();context=undefined;});
const nativePng=()=>createCanvas(2,2).toBuffer("image/png");
function icon(body:Buffer,type="image/png"):SafeResponse{return{statusCode:200,headers:{"content-type":type},url:"https://indexer.example/favicon.ico",body,text:()=>"",json:()=>null};}
const definition=(links="  - https://indexer.example/")=>`id: fixture-site
name: Fixture site
type: public
links:
${links}
caps:
  modes:
    search: [q]
search:
  paths:
    - path: /search
  rows:
    selector: .row
  fields:
    title:
      selector: .title
`;
async function fixture(settings:Record<string,string>={}){
 context=await createSqliteTestDb();const db=context.handle.db,id=randomUUID(),now=nowIso();await db.insertInto("indexers").values({id,name:"Native fixture",protocol:"torznab",enabled:1,priority:1,url:"http://127.0.0.1:9696/1/api?apikey=private-api-key",api_key:"private-api-key",categories:"[]",definition_id:null,settings:JSON.stringify(settings),request_delay_ms:null,rate_limit_per_hour:null,query_limit_per_day:null,grab_limit_per_day:null,minimum_seeders:null,seed_ratio:null,seed_time_minutes:null,pack_seed_time_minutes:null,proxy:JSON.stringify({kind:"flaresolverr",url:"http://127.0.0.1:8191"}),created_at:now,updated_at:now}).execute();const request=vi.fn<HttpRequester["request"]>(async()=>icon(nativePng())),read=createIndexerFaviconService(db,{request}),assertCurrent=vi.fn(async()=>undefined);return{db,id,request,read,assertCurrent,options:{assertCurrent}};
}
it("admits native bounded PNG and ICO envelopes and rejects HTML, SVG, corrupt chunks, oversized pixels and bad ICO offsets",()=>{
 const png=nativePng();expect(validateIndexerFavicon(png,"image/png")).toBe("image/png");const ico=Buffer.alloc(22+png.length);ico.writeUInt16LE(1,2);ico.writeUInt16LE(1,4);ico[6]=2;ico[7]=2;ico.writeUInt16LE(1,10);ico.writeUInt16LE(32,12);ico.writeUInt32LE(png.length,14);ico.writeUInt32LE(22,18);png.copy(ico,22);expect(validateIndexerFavicon(ico,"image/vnd.microsoft.icon")).toBe("image/x-icon");
 const corrupt=Buffer.from(png);corrupt[corrupt.length-1]=corrupt[corrupt.length-1]!^1;expect(validateIndexerFavicon(corrupt,"image/png")).toBeNull();expect(validateIndexerFavicon(Buffer.from("<svg onload='bad()'/>"),"image/svg+xml")).toBeNull();expect(validateIndexerFavicon(Buffer.from("<html>challenge</html>"),"image/png")).toBeNull();expect(validateIndexerFavicon(createCanvas(257,1).toBuffer("image/png"),"image/png")).toBeNull();ico.writeUInt32LE(1,18);expect(validateIndexerFavicon(ico,"image/x-icon")).toBeNull();
 for(const value of ["http://indexer.example","https://user:password@indexer.example/","https://indexer.example/?key=secret","https://indexer.example/#token","https://127.0.0.1/","https://[::1]/","https://indexer.example:444/"])expect(indexerWebsiteOrigin(value)).toBeNull();
});
it("never infers a website from an API relay; uses only reviewed website origin without keys/cookies/proxy and caches validated images",async()=>{
 const f=await fixture();expect(await f.read(f.id,f.options)).toEqual({status:"fallback",reasonCode:"website-unknown"});expect(f.request).not.toHaveBeenCalled();await f.db.updateTable("indexers").set({settings:JSON.stringify({mediarrWebsiteUrl:"https://indexer.example/",cookie:"do-not-forward"})}).where("id","=",f.id).execute();const first=await f.read(f.id,f.options);expect(first.status).toBe("ready");expect(await f.read(f.id,f.options)).toEqual(first);expect(f.request).toHaveBeenCalledExactlyOnceWith("https://indexer.example/favicon.ico",expect.objectContaining({method:"GET",redirect:"manual",headers:{accept:"image/png,image/x-icon,image/vnd.microsoft.icon"},maxResponseBytes:262144,timeoutMs:5000}));expect(JSON.stringify(f.request.mock.calls)).not.toMatch(/private-api-key|do-not-forward|8191|9696/);
 f.assertCurrent.mockRejectedValueOnce(new Error("Role changed"));await expect(f.read(f.id,f.options)).rejects.toThrow("Role changed");expect(f.request).toHaveBeenCalledTimes(1);
});
it("proves the selected native definition link and SHA, while ambiguous origins and base mismatch stay unknown",async()=>{
 const f=await fixture(),store=new DefinitionStore(f.db),row=await store.import(definition(),null);expect(row.schema_valid).toBe(1);await f.db.updateTable("indexers").set({protocol:"definition",definition_id:row.id,url:"https://indexer.example/"}).where("id","=",f.id).execute();expect((await f.read(f.id,f.options)).status).toBe("ready");expect(parseStoredIndexerDefinition(row.yaml,"a".repeat(64))).toBeNull();expect(parseStoredIndexerDefinition("x".repeat(524289),createHash("sha256").update("x".repeat(524289)).digest("hex"))).toBeNull();
 await store.import(definition("  - https://indexer.example/\n  - https://other.example/"),null);expect(await f.read(f.id,f.options)).toMatchObject({status:"fallback",reasonCode:"website-unknown"});await store.import(definition(),null);await f.db.updateTable("indexers").set({url:"https://relay.example/api"}).where("id","=",f.id).execute();expect((await f.read(f.id,f.options)).status).toBe("fallback");expect(f.request).toHaveBeenCalledTimes(1);
});
it("deduplicates in-flight work, negative-caches unsupported bytes and refuses configuration drift before exposing a response",async()=>{
 const f=await fixture({mediarrWebsiteUrl:"https://indexer.example"});let release:()=>void=()=>undefined;const wait=new Promise<void>(resolve=>{release=resolve;});f.request.mockImplementationOnce(async()=>{await wait;return icon(Buffer.from("<html>not an icon</html>"),"text/html");});const one=f.read(f.id,f.options),two=f.read(f.id,f.options);await vi.waitFor(()=>expect(f.request).toHaveBeenCalledTimes(1));release();expect(await one).toMatchObject({reasonCode:"favicon-unsupported"});expect(await two).toEqual(await one);expect(await f.read(f.id,f.options)).toEqual(await one);expect(f.request).toHaveBeenCalledTimes(1);
 await f.db.updateTable("indexers").set({settings:JSON.stringify({mediarrWebsiteUrl:"https://indexer.example",reviewRevision:randomUUID()})}).where("id","=",f.id).execute();f.request.mockImplementationOnce(async()=>{await f.db.updateTable("indexers").set({settings:"{}"}).where("id","=",f.id).execute();return icon(nativePng());});await expect(f.read(f.id,f.options)).rejects.toThrow("Indexer website changed");expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
});

it("serves actual native API bytes under Observe and saves only reviewed website CAS settings while preserving sealed secrets",async()=>{
 const f=await fixture({mediarrWebsiteUrl:"https://indexer.example",apikey:"enc:retained-exact-value"}),directory=await mkdtemp(path.join(os.tmpdir(),"mediarr-icon-api-")),config=loadConfig({MEDIARR_ENV:"test",MEDIARR_LOG_LEVEL:"error",MEDIARR_DATA_DIR:directory}),runtime=createRuntime(f.db,{dataDir:directory,appConfig:config}),request=vi.spyOn(SafeHttpClient.prototype,"request").mockImplementation(async url=>{if(String(url)!=="https://indexer.example/favicon.ico")throw new Error("Unexpected disposable request");return icon(nativePng());}),app=await buildApp({config,dbHandle:context!.handle,runtime});
 try{await app.ready();const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"disposable-indexer-icon-password"}}),headers={cookie:`mediarr_session=${setup.cookies.find(cookie=>cookie.name==="mediarr_session")!.value}`},url=`/api/v1/indexers/${f.id}`;await runtime.mode.setObserve(true);
 const first=await app.inject({url:`${url}/favicon`,headers});expect(first.statusCode,first.body).toBe(200);expect(first.headers["content-type"]).toBe("image/png");expect(first.headers["x-content-type-options"]).toBe("nosniff");expect(first.headers["cache-control"]).toContain("no-store");expect(first.rawPayload).toEqual(nativePng());expect((await app.inject({url:`${url}/favicon?url=https://other.example`,headers})).statusCode).toBe(400);expect(request).toHaveBeenCalledTimes(1);
 const read=await app.inject({url:`${url}/website`,headers});expect(read.statusCode,read.body).toBe(200);expect(read.json()).toMatchObject({websiteOrigin:"https://indexer.example",source:"operator"});expect(read.body).not.toMatch(/apikey|enc:|9696|api_key/);const revision=read.json().revision;
 expect([403,503]).toContain((await app.inject({method:"PUT",url:`${url}/website`,headers,payload:{websiteOrigin:null,expectedRevision:revision}})).statusCode);await runtime.mode.setObserve(false);const clear=await app.inject({method:"PUT",url:`${url}/website`,headers,payload:{websiteOrigin:null,expectedRevision:revision}});expect(clear.statusCode,clear.body).toBe(200);expect(clear.json()).toMatchObject({websiteOrigin:null,source:"unknown"});expect(clear.json().revision).not.toBe(revision);expect((await app.inject({method:"PUT",url:`${url}/website`,headers,payload:{websiteOrigin:"https://indexer.example",expectedRevision:revision}})).statusCode).toBe(409);
 const fallback=await app.inject({url:`${url}/favicon`,headers});expect(fallback.statusCode).toBe(204);expect(fallback.headers["x-mediarr-favicon-reason"]).toBe("website-unknown");const restored=await app.inject({method:"PUT",url:`${url}/website`,headers,payload:{websiteOrigin:"https://indexer.example/",expectedRevision:clear.json().revision}});expect(restored.statusCode,restored.body).toBe(200);expect(restored.json()).toMatchObject({websiteOrigin:"https://indexer.example",source:"operator"});expect(restored.json().revision).not.toBe(revision);expect(JSON.parse((await f.db.selectFrom("indexers").select("settings").where("id","=",f.id).executeTakeFirstOrThrow()).settings).apikey).toBe("enc:retained-exact-value");expect((await app.inject({method:"PUT",url:`${url}/website`,headers,payload:{websiteOrigin:"https://indexer.example/path",expectedRevision:restored.json().revision}})).statusCode).toBe(400);

 const protectedBefore=JSON.parse((await f.db.selectFrom("indexers").select("settings").where("id","=",f.id).executeTakeFirstOrThrow()).settings);const generic=await app.inject({method:"PUT",url,headers,payload:{settings:{apikey:"enc:retained-exact-value",ordinary:"new-setting"}}});expect(generic.statusCode,generic.body).toBe(200);const protectedAfter=JSON.parse((await f.db.selectFrom("indexers").select("settings").where("id","=",f.id).executeTakeFirstOrThrow()).settings);expect(protectedAfter).toMatchObject({mediarrWebsiteUrl:protectedBefore.mediarrWebsiteUrl,mediarrWebsiteRevision:protectedBefore.mediarrWebsiteRevision,ordinary:"new-setting"});expect((await app.inject({method:"PUT",url,headers,payload:{settings:{mediarrWebsiteRevision:randomUUID()}}})).statusCode).toBe(400);expect((await app.inject({method:"POST",url:"/api/v1/indexers",headers,payload:{name:"Forged website",protocol:"torznab",url:"https://api.example",settings:{mediarrWebsiteUrl:"https://other.example"}}})).statusCode).toBe(400);
 await runtime.mode.setObserve(true);request.mockImplementationOnce(async()=>{await f.db.updateTable("users").set({disabled_at:nowIso()}).execute();return icon(nativePng());});const revoked=await app.inject({url:`${url}/favicon`,headers});expect(revoked.statusCode,revoked.body).toBe(403);expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
 }finally{await app.close();await rm(directory,{recursive:true,force:true});}
});
