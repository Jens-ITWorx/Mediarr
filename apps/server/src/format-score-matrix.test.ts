import { randomUUID } from "node:crypto";
import { mkdtempSync,realpathSync,rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { beforeEach,afterEach,describe,expect,it,vi } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { lockCustomFormats } from "@mediarr/release-engine";
import { loadConfig } from "@mediarr/config";
import { formatScoreMatrixApplySchema,formatScoreMatrixQuerySchema } from "@mediarr/contracts";
import { ensureDefaultPolicies } from "./services/policy.js";
import { readFormatScoreMatrix,applyFormatScoreMatrix } from "./services/formatScoreMatrix.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
describe.each(await testDialects())("atomic configured score matrix [$name]",({create})=>{
  let context:TestDbContext,ids:string[];
  const db=()=>context.handle.db;
  const formats=async(count=2)=>{const at=nowIso();await db().insertInto("custom_formats").values(Array.from({length:count},(_,i)=>({id:`f-${String(i).padStart(3,"0")}`,name:`Format ${i}`,spec:JSON.stringify({conditions:[]}),media_domains:null,trash_id:null,created_at:at,updated_at:at}))).execute();};
  beforeEach(async()=>{context=await create();await ensureDefaultPolicies(db());await db().transaction().execute(lockCustomFormats);const base=await db().selectFrom("quality_profiles").selectAll().orderBy("created_at").executeTakeFirstOrThrow();ids=[base.id,randomUUID()];await db().insertInto("quality_profiles").values({...base,id:ids[1]!,name:"Second matrix profile",created_at:new Date(Date.parse(base.created_at)+1000).toISOString()}).execute();await formats();});
  afterEach(async()=>{vi.restoreAllMocks();await context?.cleanup();});
  const read=()=>readFormatScoreMatrix(db(),{profileIds:ids,offset:0,limit:50});
  const request=async(cells:{formatId:string;score:number|null}[][])=>{const page=await read();return {operationId:randomUUID(),expectedCatalogRevision:page.catalogRevision,profiles:page.profiles.map((profile,index)=>({id:profile.id,expectedUpdatedAt:profile.updatedAt,expectedRevision:profile.revision,cells:cells[index]??[]}))};};
  const authority=async()=>{};
  it("preserves legal legacy profile IDs through an explicit JSON-array query",async()=>{
    const legacy="legacy,profile";await db().updateTable("quality_profiles").set({id:legacy}).where("id","=",ids[1]!).execute();ids[1]=legacy;
    const query=formatScoreMatrixQuerySchema.parse({profileIds:JSON.stringify(ids)});expect(query.profileIds).toEqual(ids);expect(formatScoreMatrixQuerySchema.parse(query).profileIds).toEqual(ids);
    expect((await readFormatScoreMatrix(db(),{profileIds:query.profileIds,offset:query.offset,limit:query.limit})).profiles.map(profile=>profile.id)).toEqual(ids);
  });
  it("commits finite decimal and negative weights atomically and preserves every other profile field",async()=>{
    await db().insertInto("app_settings").values({key:`policy.profile.archived:${ids[1]}`,value:nowIso(),updated_at:nowIso()}).execute();
    const before=await db().selectFrom("quality_profiles").selectAll().orderBy("id").execute(),snapshot=await read(),input=await request([[{formatId:"f-000",score:-2.5}],[{formatId:"f-001",score:10.25}]]),receipt=await applyFormatScoreMatrix(db(),input,"actor",authority);
    expect(receipt.profiles.map(profile=>profile.configuredTotal)).toEqual([-2.5,10.25]);expect(receipt.profiles.every(profile=>profile.changed)).toBe(true);
    const after=await db().selectFrom("quality_profiles").selectAll().orderBy("id").execute();
    const rest=(rows:typeof before)=>rows.map(({format_scores:_scores,updated_at:_updated,...row})=>row);expect(rest(after)).toEqual(rest(before));const fresh=await read();expect(fresh.profiles.map(profile=>[profile.archivedAt,profile.isDefault])).toEqual(snapshot.profiles.map(profile=>[profile.archivedAt,profile.isDefault]));
    expect(await db().selectFrom("jobs").selectAll().execute()).toEqual([]);expect(await applyFormatScoreMatrix(db(),input,"actor",authority)).toEqual(receipt);
    await expect(applyFormatScoreMatrix(db(),{...input,profiles:input.profiles.map((profile,index)=>({...profile,cells:index===0?[{formatId:"f-000",score:9}]:profile.cells}))},"actor",authority)).rejects.toThrow(/different recorded input/);
  });
  it("rolls the first column back if a later score write fails",async()=>{
    const before=await db().selectFrom("quality_profiles").selectAll().orderBy("id").execute(),input=await request([[{formatId:"f-000",score:1}],[{formatId:"f-001",score:2}]]);let writes=0;
    const broken=db().withPlugin({transformQuery(args){if(args.node.kind==="UpdateQueryNode" && JSON.stringify(args.node).includes("format_scores") && ++writes===2)throw Error("Injected second score write failure");return args.node;},async transformResult(args){return args.result;}});
    await expect(applyFormatScoreMatrix(broken,input,"actor",authority)).rejects.toThrow("Injected second score write failure");expect(writes).toBe(2);expect(await db().selectFrom("quality_profiles").selectAll().orderBy("id").execute()).toEqual(before);expect(await db().selectFrom("events").select("id").where("type","=","policy.format-score-matrix.applied").execute()).toEqual([]);
  });
  it("rolls back all score writes when final current authority is denied",async()=>{
    const before=await db().selectFrom("quality_profiles").selectAll().orderBy("id").execute(),input=await request([[{formatId:"f-000",score:1}],[{formatId:"f-001",score:2}]]);let calls=0;
    await expect(applyFormatScoreMatrix(db(),input,"actor",async()=>{if(++calls===3)throw Error("Authority revoked before commit");})).rejects.toThrow("Authority revoked before commit");expect(calls).toBe(3);expect(await db().selectFrom("quality_profiles").selectAll().orderBy("id").execute()).toEqual(before);
  });
  it("does not read another catalogue batch or row page after an owned read disconnects",async()=>{
    await db().deleteFrom("custom_formats").execute();await formats(300);let arrived!:()=>void,release!:()=>void,held:unknown,reads=0;
    const ready=new Promise<void>(resolve=>{arrived=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;}),controller=new AbortController();
    const tracked=db().withPlugin({transformQuery(args){if(args.node.kind==="SelectQueryNode" && JSON.stringify(args.node).includes("custom_formats")){reads++;held=args.queryId;}return args.node;},async transformResult(args){if(args.queryId===held){arrived();await gate;}return args.result;}});
    const pending=readFormatScoreMatrix(tracked,{profileIds:ids,offset:0,limit:50},controller.signal);await ready;controller.abort(new Error("Matrix closed"));release();await expect(pending).rejects.toThrow("Matrix closed");expect(reads).toBe(1);
  });
  it("binds full profile semantics and the entire catalogue, not just visible rows",async()=>{
    const input=await request([[{formatId:"f-000",score:1}],[]]);await db().updateTable("quality_profiles").set({min_format_score:99}).where("id","=",ids[1]!).execute();await expect(applyFormatScoreMatrix(db(),input,"actor",authority)).rejects.toThrow(/profile changed/);
    const second=await request([[{formatId:"f-000",score:1}],[]]);await db().updateTable("custom_formats").set({name:"Changed without timestamp bump"}).where("id","=","f-001").execute();await expect(applyFormatScoreMatrix(db(),second,"actor",authority)).rejects.toThrow(/catalogue changed/);
  });
  it("exposes dangling keys and removes only explicitly reviewed keys before canonical validation",async()=>{
    await db().updateTable("quality_profiles").set({format_scores:JSON.stringify({"f-000":1,"missing-a":0,"missing-b":4})}).where("id","=",ids[0]!).execute();const page=await read();expect(page.profiles[0]).toMatchObject({configuredTotal:5,invalidFormatCount:2,invalidFormatIds:["missing-a","missing-b"]});expect(page.rows.filter(row=>row.kind==="missing").map(row=>row.id)).toEqual(["missing-a","missing-b"]);
    const partial=await request([[{formatId:"missing-a",score:null}],[]]);await expect(applyFormatScoreMatrix(db(),partial,"actor",authority)).rejects.toThrow(/deleted custom formats/i);expect(JSON.parse((await db().selectFrom("quality_profiles").select("format_scores").where("id","=",ids[0]!).executeTakeFirstOrThrow()).format_scores)).toEqual({"f-000":1,"missing-a":0,"missing-b":4});
    const complete=await request([[{formatId:"missing-a",score:null},{formatId:"missing-b",score:null}],[]]);expect((await applyFormatScoreMatrix(db(),complete,"actor",authority)).profiles[0]).toMatchObject({changed:true,configuredTotal:1});expect(JSON.parse((await db().selectFrom("quality_profiles").select("format_scores").where("id","=",ids[0]!).executeTakeFirstOrThrow()).format_scores)).toEqual({"f-000":1});
  });
  it("pages beyond256 actual formats without hidden truncation or false global totals",async()=>{
    await db().deleteFrom("custom_formats").execute();await formats(300);const first=await readFormatScoreMatrix(db(),{profileIds:ids,offset:0,limit:100}),last=await readFormatScoreMatrix(db(),{profileIds:ids,offset:250,limit:100,expectedCatalogRevision:first.catalogRevision});
    expect(first.paging).toEqual({offset:0,limit:100,total:300,hasMore:true});expect(last.paging).toEqual({offset:250,limit:100,total:300,hasMore:false});expect(last.rows).toHaveLength(50);expect(last.rows.at(-1)?.id).toBe("f-299");expect(last.catalogRevision).toBe(first.catalogRevision);
  });
  it("keeps malformed or overflowing configured totals unknown and repairs only explicit numeric cells",async()=>{
    await db().updateTable("quality_profiles").set({format_scores:JSON.stringify({"f-000":"bad","f-001":1})}).where("id","=",ids[0]!).execute();const page=await read();expect(page.profiles[0]).toMatchObject({configuredTotal:null,invalidWeights:true});expect(page.profiles[0]!.cells[0]).toEqual({formatId:"f-000",present:true,score:null});
    expect((await applyFormatScoreMatrix(db(),await request([[{formatId:"f-000",score:-2.5}],[]]),"actor",authority)).profiles[0]?.configuredTotal).toBe(-1.5);
    await db().updateTable("quality_profiles").set({format_scores:JSON.stringify({"f-000":1e308,"f-001":1e308})}).where("id","=",ids[0]!).execute();expect((await read()).profiles[0]).toMatchObject({configuredTotal:null,invalidWeights:false});
    await db().updateTable("quality_profiles").set({format_scores:"{broken"}).where("id","=",ids[0]!).execute();expect((await read()).profiles[0]!.cells[0]).toEqual({formatId:"f-000",present:null,score:null});await expect(applyFormatScoreMatrix(db(),await request([[{formatId:"f-000",score:1}],[]]),"actor",authority)).rejects.toThrow(/malformed/);
  });
  it("enforces changed-cell bounds and never deletes registered keys implicitly",async()=>{
    const input=await request([[{formatId:"f-000",score:null}],[]]);await expect(applyFormatScoreMatrix(db(),input,"actor",authority)).rejects.toThrow(/Only an existing missing-format/);
    expect(formatScoreMatrixApplySchema.safeParse({...input,profiles:[{...input.profiles[0],cells:Array.from({length:257},(_,i)=>({formatId:String(i),score:i}))}]}).success).toBe(false);
    expect((await applyFormatScoreMatrix(db(),await request([[{formatId:"f-000",score:0}],[]]),"actor",authority)).profiles.every(profile=>!profile.changed)).toBe(true);
  });
  it("uses current admin/Observe guards on the real atomic route and retains legacy dangling rejection",async()=>{
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-score-matrix-"))),runtime=createRuntime(db(),{dataDir:directory}),app=await buildApp({dbHandle:context.handle,runtime,config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),webDistDir:path.join(directory,"no-web")});
    try{
      await app.ready(); // Exercise actual application registration.
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(row=>row.name==="mediarr_session")!.value}`;
      const input=await request([[{formatId:"f-000",score:3}],[]]),put=(url:string,payload:object)=>app.inject({method:"PUT",url:`/api/v1${url}`,headers:{cookie},payload});
      await runtime.mode.setObserve(true);expect((await put("/policy/format-score-matrix",input)).statusCode).toBe(503);await runtime.mode.setObserve(false);
      const original=runtime.authorizeDatabaseMutation.bind(runtime);vi.spyOn(runtime,"authorizeDatabaseMutation").mockImplementation(async(trx,op)=>{const grant=await original(trx,op);if(op==="policy.format-score-matrix.update")await trx.updateTable("users").set({role:"operator"}).where("username","=","admin").execute();return grant;});
      expect((await put("/policy/format-score-matrix",input)).statusCode).toBe(403);expect(JSON.parse((await db().selectFrom("quality_profiles").select("format_scores").where("id","=",ids[0]!).executeTakeFirstOrThrow()).format_scores)).toEqual({});
      vi.restoreAllMocks();expect((await put(`/policy/profiles/${ids[0]}`,{expectedUpdatedAt:input.profiles[0]!.expectedUpdatedAt,formatScores:{"missing-format":1}})).statusCode).toBe(400);expect(await db().selectFrom("jobs").selectAll().execute()).toEqual([]);
    }finally{await app.close();await runtime.stop();if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-score-matrix-"))throw Error("Unexpected matrix cleanup target");rmSync(directory,{recursive:true,force:true});}
  });
});
