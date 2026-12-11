import { randomUUID } from "node:crypto";
import { mkdtempSync,realpathSync,rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { beforeEach,afterEach,describe,expect,it,vi } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { nowIso,type DecisionSnapshotsTable } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import { evaluateFormat,parseRelease } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import * as recent from "./services/recentFormatTest.js";
describe.each(await testDialects())("bounded real recorded format test [$name]",({create})=>{
  let context:TestDbContext;const db=()=>context.handle.db;
  beforeEach(async()=>{context=await create();});afterEach(async()=>{vi.restoreAllMocks();await context?.cleanup();});
  const body=()=>({requestId:randomUUID(),formatId:null,formatUpdatedAt:null,spec:{conditions:[{type:"title" as const,patterns:["MATCH"]}]},mediaDomains:null});
  const candidate=(title:string,key=title,sizeBytes:number|null=100)=>({title,groupKey:key,sizeBytes,downloadUrl:"https://never-expose.invalid/?apikey=private",rawPayload:{credential:"private"}});
  const snapshot=(candidates:unknown[],patch:Partial<DecisionSnapshotsTable>={}):DecisionSnapshotsTable=>({id:randomUUID(),resource_ref:`movie:${randomUUID()}`,search_attempt_id:null,profile_id:null,config_fingerprint:"fixture",candidates:JSON.stringify(candidates),winner_title:null,decided_at:"2026-11-01T00:00:00.000Z",correlation_id:randomUUID(),policy:null,policy_version:null,ranking:null,inputs:JSON.stringify({version:1,matcher:false,target:{domain:"movie"},groups:[]}),...patch});
  const insert=async(rows:ReturnType<typeof snapshot>[])=>{await db().insertInto("decision_snapshots").values(rows).execute();};
  it("runs the canonical evaluator on stored title/size with bounded known match and nonmatch examples only",async()=>{
    await insert([snapshot(Array.from({length:12},(_,i)=>candidate(`${i%2===0?"MATCH":"OTHER"}.2024.1080p.WEB-DL-GRP.${i}`)))]);
    const input=body(),result=await recent.testRecentFormat(db(),input,{adult:true});expect(result.counts).toMatchObject({observationsScanned:12,uniqueCandidates:12,duplicateObservations:0,matched:6,notMatched:6,evaluated:12,canonicalMatched:6,canonicalNotMatched:6,unknown:0});expect(result.examples.matched).toHaveLength(5);expect(result.examples.notMatched).toHaveLength(5);expect(result.provenance).toMatchObject({selectionScope:"recent-snapshot-window-current-access",evidenceScope:"recorded-title-and-size-reparsed",historyComplete:true,unreadableSnapshots:0});
    for(const row of [...result.examples.matched,...result.examples.notMatched])expect(row.canonicalMatched).toBe(evaluateFormat(input.spec,parseRelease(row.title),row.title,row.sizeBytes).matched);
    const text=JSON.stringify(result);expect(text).not.toContain("never-expose");expect(text).not.toContain("rawPayload");expect(text).not.toContain("resource_ref");
  });
  it("keeps primitive candidate array elements unknown without failing the bounded projection",async()=>{
    await insert([snapshot(["unquoted primitive title",null,42,true,candidate("MATCH.VALID")])]);
    const result=await recent.testRecentFormat(db(),body(),{adult:true});
    expect(result.counts).toMatchObject({observationsScanned:5,uniqueCandidates:5,unknown:4,matched:1,evaluated:1});
    expect(result.examples.matched[0]?.title).toBe("MATCH.VALID");expect(result.provenance.unreadableSnapshots).toBe(0);
  });
  it("limits the SQL observation projection to500 and does not hydrate stored megabyte blobs",async()=>{
    await insert([snapshot(Array.from({length:501},(_,i)=>candidate(`MATCH.${i}`)),{inputs:JSON.stringify({target:{domain:"movie"},unneeded:"x".repeat(1048576)})})]);
    let largest=0,rows=0;const tracked=db().withPlugin({transformQuery(args){return args.node;},async transformResult(args){largest=Math.max(largest,JSON.stringify(args.result).length);rows=Math.max(rows,args.result.rows.length);return args.result;}});
    const result=await recent.testRecentFormat(tracked,body(),{adult:true});expect(result.counts).toMatchObject({observationsScanned:500,matched:500,uniqueCandidates:500,insufficientHistory:false});expect(result.provenance.historyComplete).toBe(false);expect(rows).toBeLessThanOrEqual(500);expect(largest).toBeLessThan(150000);
  });
  it("chooses the raw500 snapshot-ID window before excluding unknown/private history",async()=>{
    const hidden=Array.from({length:501},(_,i)=>snapshot([candidate(`SECRET.${i}`)],{inputs:i%2===0?null:JSON.stringify({target:{domain:"adult"}}),resource_ref:i%2===0?`movie:${randomUUID()}`:`adult-scene:${randomUUID()}`,decided_at:"2026-11-02T00:00:00.000Z"}));
    await insert([...hidden,snapshot([candidate("MATCH.OLDER_PUBLIC_SHOULD_NOT_LOAD")],{decided_at:"2020-01-01T00:00:00.000Z"})]);
    const result=await recent.testRecentFormat(db(),body(),{adult:false});expect(result.counts.observationsScanned).toBe(0);expect(result.provenance).toMatchObject({snapshotsExamined:0,historyComplete:false});expect(JSON.stringify(result)).not.toContain("SECRET");expect(JSON.stringify(result)).not.toContain("OLDER_PUBLIC");
  });
  it("never exposes unknown-domain/private candidates or private correlation counts outside Adult scope",async()=>{
    const privateRow=snapshot([candidate("MATCH.PRIVATE_CORRELATION")]);await insert([snapshot([candidate("MATCH.PUBLIC")]),snapshot([candidate("MATCH.UNKNOWN_DOMAIN")],{inputs:null}),snapshot([candidate("MATCH.MALFORMED_INPUT")],{inputs:"{invalid"}),privateRow]);
    await db().insertInto("privacy_correlations").values({correlation_id:privateRow.correlation_id,scope:"adult",created_at:nowIso()}).execute();
    const result=await recent.testRecentFormat(db(),body(),{adult:false});expect(result.counts.observationsScanned).toBe(1);expect(result.provenance.snapshotsExamined).toBe(1);expect(result.provenance.historyComplete).toBe(false);expect(result.examples.matched[0]?.title).toBe("MATCH.PUBLIC");
  });
  it("reports unreadable snapshots separately and deduplicates only exact retained group identity",async()=>{
    await insert([snapshot([candidate("MATCH.SAME","same"),candidate("MATCH.SAME","same"),{title:"MATCH.SAME",sizeBytes:100},{title:"MATCH.SAME",sizeBytes:100}]),snapshot([],{candidates:"{invalid"})]);
    const result=await recent.testRecentFormat(db(),body(),{adult:true});expect(result.counts).toMatchObject({observationsScanned:4,uniqueCandidates:3,duplicateObservations:1,matched:3});expect(result.provenance).toMatchObject({unreadableSnapshots:1,historyComplete:false});
  });
  it("retains the legacy missing-size negate boolean while reporting its incomplete evidence separately",async()=>{
    await insert([snapshot([candidate("MATCH.2024",undefined,null)])]);const input={...body(),spec:{conditions:[{type:"size" as const,minBytes:1,negate:true}]}},result=await recent.testRecentFormat(db(),input,{adult:true});
    expect(evaluateFormat(input.spec,parseRelease("MATCH.2024"),"MATCH.2024",null).matched).toBe(true);expect(result.counts).toMatchObject({matched:0,notMatched:0,unknown:1,evaluated:1,canonicalMatched:1,canonicalNotMatched:0});expect(result.provenance.legacyMissingFacts).toBe(true);expect(result.examples.unknown[0]).toMatchObject({canonicalMatched:true,canonicalValid:true,evidenceComplete:false,unknownReason:"missing_condition_facts"});
  });
  it("separates domain-inapplicable records from unknown domain and preserves canonical v2 unknown evidence",async()=>{
    await insert([snapshot([candidate("MATCH.MOVIE")]),snapshot([candidate("MATCH.BOOK")],{inputs:JSON.stringify({target:{domain:"book"}})}),snapshot([candidate("MATCH.UNKNOWN")],{inputs:null})]);
    const scoped=await recent.testRecentFormat(db(),{...body(),mediaDomains:["movie"]},{adult:true});expect(scoped.counts).toMatchObject({matched:1,outOfScope:1,unknown:1});expect(scoped.examples.unknown[0]?.unknownReason).toBe("missing_domain");
    const v2={...body(),spec:{conditions:[],version:2 as const,expression:{op:"condition" as const,condition:{type:"size" as const,minBytes:1}}}};await db().deleteFrom("decision_snapshots").execute();await insert([snapshot([candidate("MATCH",undefined,null)])]);const result=await recent.testRecentFormat(db(),v2,{adult:true});expect(result.counts).toMatchObject({unknown:1,canonicalNotMatched:1,matched:0});expect(result.provenance).toMatchObject({canonicalSpecVersion:"v2",legacyMissingFacts:false});
  });
  it("keeps unusable titles/dates unknown and flags display truncation without evaluating a truncated title",async()=>{
    await insert([snapshot([candidate(`MATCH.${"x".repeat(600)}`),candidate(`MATCH.${"x".repeat(5000)}`),{title:null}]),snapshot([candidate("MATCH.BAD_DATE")],{decided_at:"bad-date"})]);
    const result=await recent.testRecentFormat(db(),body(),{adult:true});expect(result.counts).toMatchObject({matched:1,unknown:3});expect(result.examples.matched[0]?.title.length).toBe(500);expect(result.examples.matched[0]?.titleTruncated).toBe(true);
  });
  it("aborts after a held bounded metadata projection before reading candidate rows",async()=>{
    await insert([snapshot([candidate("MATCH")])]);let ready!:()=>void,release!:()=>void,held:unknown,reads=0;const arrived=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;}),controller=new AbortController();
    const tracked=db().withPlugin({transformQuery(args){if(JSON.stringify(args.node).includes("recent_ids")){held=args.queryId;reads++;}if(JSON.stringify(args.node).includes("group_key"))reads++;return args.node;},async transformResult(args){if(args.queryId===held){ready();await gate;}return args.result;}});
    const pending=recent.testRecentFormat(tracked,body(),{adult:true},controller.signal);await arrived;controller.abort(new Error("Panel closed"));release();await expect(pending).rejects.toThrow("Panel closed");expect(reads).toBe(1);
  });
  it("binds saved-format base versions and rejects invalid draft specs before scanning history",async()=>{
    const id=randomUUID(),at=nowIso();await db().insertInto("custom_formats").values({id,name:"Saved",spec:JSON.stringify(body().spec),media_domains:null,trash_id:null,created_at:at,updated_at:at}).execute();
    await expect(recent.testRecentFormat(db(),{...body(),formatId:id,formatUpdatedAt:"1999-01-01T00:00:00.000Z"},{adult:true})).rejects.toThrow(/saved format changed/i);
    await expect(recent.testRecentFormat(db(),{...body(),spec:{conditions:[{type:"title",patterns:["["]}]}},{adult:true})).rejects.toThrow(/pattern/i);
  });
  it("allows the actual read-only route in Observe and discards results after current Adult permission changes",async()=>{
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-recent-format-"))),runtime=createRuntime(db(),{dataDir:directory}),app=await buildApp({dbHandle:context.handle,runtime,config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),webDistDir:path.join(directory,"no-web")});
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(row=>row.name==="mediarr_session")!.value}`,post=(payload:object)=>app.inject({method:"POST",url:"/api/v1/policy/formats/test-recent",headers:{cookie},payload});
      await runtime.mode.setObserve(true);await insert([snapshot([candidate("MATCH.PUBLIC")])]);const before=await db().selectFrom("decision_snapshots").selectAll().execute(),jobsBefore=await db().selectFrom("jobs").selectAll().execute(),eventsBefore=await db().selectFrom("events").selectAll().execute(),result=await post(body());expect(result.statusCode,result.body).toBe(200);expect(result.json().counts.matched).toBe(1);expect(await db().selectFrom("decision_snapshots").selectAll().execute()).toEqual(before);expect(await db().selectFrom("jobs").selectAll().execute()).toEqual(jobsBefore);expect(await db().selectFrom("events").selectAll().execute()).toEqual(eventsBefore);
      const actor=await db().selectFrom("users").select("id").where("username","=","admin").executeTakeFirstOrThrow();await db().insertInto("user_permissions").values({user_id:actor.id,permission:"adult",granted_at:nowIso(),granted_by:actor.id}).execute();await db().insertInto("app_settings").values({key:"adult.enabled",value:"1",updated_at:nowIso()}).onConflict(conflict=>conflict.column("key").doUpdateSet({value:"1"})).execute();await insert([snapshot([candidate("MATCH.PRIVATE_DO_NOT_EXPOSE")],{resource_ref:`adult-scene:${randomUUID()}`,inputs:JSON.stringify({target:{domain:"adult"}})})]);
      const original=recent.testRecentFormat;vi.spyOn(recent,"testRecentFormat").mockImplementation(async(...args)=>{const value=await original(...args);await db().deleteFrom("user_permissions").where("user_id","=",actor.id).where("permission","=","adult").execute();return value;});
      const revoked=await post(body());expect(revoked.statusCode).toBe(403);expect(revoked.body).not.toContain("PRIVATE_DO_NOT_EXPOSE");
    }finally{await app.close();await runtime.stop();if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-recent-format-"))throw Error("Unexpected recent-format cleanup target");rmSync(directory,{recursive:true,force:true});}
  });
});
