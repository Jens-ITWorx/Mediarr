import { randomUUID } from "node:crypto";
import { mkdtempSync,realpathSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach,afterEach,describe,expect,it,vi } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { isPostgresDb,nowIso,type AttentionIncidentsTable,type Selectable } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import { JobEngine,type JobHandler } from "@mediarr/jobs";
import { attentionActionReceiptSchema,attentionIncidentSchema } from "@mediarr/contracts";
import { AttentionInbox,HealthCoach } from "./services/operations.js";
import { attentionPrivacyGuardRef,safeAttentionHref,projectAttentionIncident } from "./services/attentionActions.js";
import { isAdultRef } from "./services/adultScope.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
const stamp="2026-01-01T00:00:00.000Z";
const incident=(patch:Partial<Selectable<AttentionIncidentsTable>>={}):Selectable<AttentionIncidentsTable>=>({id:randomUUID(),fingerprint:randomUUID(),kind:"fixture",severity:"warning",title:"Recorded incident",detail:null,source:"fixture",affected:null,actions:JSON.stringify(["retest","snooze","resolve"]),occurrences:1,first_seen_at:stamp,last_seen_at:stamp,state:"open",snoozed_until:null,resolved_at:null,updated_at:stamp,explanation:null,privacy_scope:null,...patch});
describe("typed attention links",()=>{
  it("binds private Attention guards to the canonical Adult classifier",()=>{
    const id=randomUUID();expect(attentionPrivacyGuardRef(id,null)).toBeUndefined();
    expect(attentionPrivacyGuardRef(id,"adult")).toBe(`adult-attention:${id}`);
    expect(isAdultRef(attentionPrivacyGuardRef(id,"adult"))).toBe(true);
    expect(isAdultRef(`adult:attention:${id}`)).toBe(false);
  });
  it("rejects unadvertised repair or open steps and resolved actionable responses",()=>{
    const item=projectAttentionIncident(incident({actions:JSON.stringify(["open:/activity","retest"])}));
    expect(attentionIncidentSchema.safeParse(item).success).toBe(true);
    expect(attentionIncidentSchema.safeParse({...item,actions:["open:/activity"]}).success).toBe(false);
    expect(attentionIncidentSchema.safeParse({...item,actions:["retest"]}).success).toBe(false);
    expect(attentionIncidentSchema.safeParse({...item,nextSteps:[{kind:"open",href:"/operations",label:"open_related"}]}).success).toBe(false);
    expect(attentionIncidentSchema.safeParse({...item,state:"resolved",resolved_at:stamp}).success).toBe(false);
    expect(attentionIncidentSchema.safeParse({...item,state:"resolved",resolved_at:stamp,nextSteps:[]}).success).toBe(true);
  });
  it("allows only same-app actions and rejects browser-normalized external links",()=>{
    expect(safeAttentionHref("/activity?tab=downloads")).toBe("/activity?tab=downloads");
    expect(safeAttentionHref("/wanted?domain=series&state=missing")).toBe("/wanted?domain=series&state=missing");
    for(const href of ["//outside.invalid","/\\outside.invalid","/operations\n","/unknown-route","/operations%0a","https://outside.invalid"])expect(safeAttentionHref(href)).toBeNull();
    const projected=projectAttentionIncident(incident({actions:JSON.stringify(["open:/activity","open:/\\outside.invalid","arbitrary-repair","retest"])}));
    expect(projected.nextSteps).toEqual([{kind:"open",href:"/activity",label:"open_related"},{kind:"action",action:"retest",label:"recheck"}]);
  });
});
describe.each(await testDialects())("attention truthful lifecycle and reviewed actions [$name]",({create})=>{
  let context:TestDbContext;const db=()=>context.handle.db;beforeEach(async()=>{context=await create();});afterEach(async()=>{vi.restoreAllMocks();vi.useRealTimers();await context.cleanup();});
  it("refreshes explicitly advertised actions on dedup and preserves omitted actions and identity",async()=>{
    const inbox=new AttentionInbox(db()),row=incident({fingerprint:"current-health",actions:JSON.stringify(["retest"])});
    await db().insertInto("attention_incidents").values(row).execute();
    const base={fingerprint:row.fingerprint,kind:"health",severity:"warning" as const,title:row.title,source:row.source,explanation:{what:"w",why:"y",impact:"i",dataSafety:"d",attempted:"a",recommended:"open settings"}};
    const before=projectAttentionIncident(row);
    expect(await inbox.raise({...base,actions:["open:/integrations","retest"]})).toBe(row.id);
    const updated=await db().selectFrom("attention_incidents").selectAll().where("id","=",row.id).executeTakeFirstOrThrow();
    expect(updated.actions).toBe(JSON.stringify(["open:/integrations","retest"]));expect(updated.first_seen_at).toBe(row.first_seen_at);expect(updated.occurrences).toBe(2);expect(projectAttentionIncident(updated).revision).not.toBe(before.revision);
    expect(await inbox.raise(base)).toBe(row.id);const preserved=await db().selectFrom("attention_incidents").selectAll().where("id","=",row.id).executeTakeFirstOrThrow();
    expect(preserved.actions).toBe(updated.actions);expect(preserved.occurrences).toBe(3);expect(preserved.first_seen_at).toBe(row.first_seen_at);
  });
  it("projects concrete safe follow-up links from the real operations sweep handler",async()=>{
    let sweep:JobHandler|undefined;const register=JobEngine.prototype.registerHandler;
    vi.spyOn(JobEngine.prototype,"registerHandler").mockImplementation(function(this:JobEngine,type,handler,options){if(type==="operations.sweep")sweep=handler;return register.call(this,type,handler,options);});
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-attention-"))),runtime=createRuntime(db(),{dataDir:directory,pollMs:10000});
    try{
      const diagnosis=(id:string,repair=false)=>({id,problem:"Recorded condition",likelyCause:"configuration",impact:"degraded",dataSafety:"no media changes",evidence:{},attempted:"recorded diagnosis",recommended:"Review the relevant configuration",retest:"cached sweep",...(repair?{repair:{kind:"retest-integration",label:"Recheck",risk:"low" as const}}:{})});
      vi.spyOn(runtime.healthCoach,"diagnose").mockResolvedValue([diagnosis("integration:fixture",true),diagnosis("path-mapping:fixture",true),diagnosis("import-silence:episodes")]);
      expect(sweep).toBeTypeOf("function");await sweep!({} as never);
      const page=await runtime.attention.page({state:"open",limit:25});
      for(const fingerprint of ["integration:fixture","path-mapping:fixture","import-silence:episodes"]){
        const stored=await db().selectFrom("attention_incidents").select("id").where("fingerprint","=",fingerprint).executeTakeFirstOrThrow(),item=page.incidents.find(value=>value.id===stored.id)!;
        expect(item.nextSteps).toContainEqual({kind:"open",href:fingerprint==="import-silence:episodes"?"/wanted?domain=series&state=missing":"/integrations",label:"open_related"});
        expect(item.explanation?.recommended).toBe("Review the relevant configuration");
      }
      expect(await db().selectFrom("jobs").select("id").where("type","=","acquire.search").execute()).toEqual([]);
    }finally{await runtime.stop();if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-attention-"))throw new Error("Unexpected Attention cleanup target");rmSync(directory,{recursive:true,force:true});}
  });
  it("orders the global top3 before paging and counts beyond500 without hiding notification failures",async()=>{
    const rows=Array.from({length:600},()=>incident({severity:"info"}));
    const criticalFirst=incident({severity:"critical",first_seen_at:"2020-01-01T00:00:00.000Z"}),criticalSecond=incident({severity:"critical",first_seen_at:"2021-01-01T00:00:00.000Z"}),warning=incident({severity:"warning",first_seen_at:"2022-01-01T00:00:00.000Z"}),notification=incident({kind:"notification_delivery_failing",severity:"warning"}),privateRow=incident({severity:"critical",privacy_scope:"adult"});
    await db().insertInto("attention_incidents").values([...rows,criticalFirst,criticalSecond,warning,notification,privateRow]).execute();
    const inbox=new AttentionInbox(db()),page=await inbox.page({state:"open",limit:3,includeNotificationFailures:true});
    expect(page.incidents.map(row=>row.id)).toEqual([criticalFirst.id,criticalSecond.id,warning.id]);expect(page.counts).toEqual({critical:2,warning:2,info:600,open:604,snoozed:0,resolved:0});
    expect(page.pagination).toEqual({offset:0,limit:3,total:604,hasMore:true});expect(page.notificationFailures?.map(row=>row.id)).toEqual([notification.id]);expect((await inbox.counts()).open).toBe(604);expect((await inbox.page({state:"open",limit:3},{adult:true})).counts.open).toBe(605);
  });
  it("recovers open and snoozed incidents with a stable resolved timestamp",async()=>{
    const open=incident({fingerprint:"recovered"}),snoozed=incident({fingerprint:"recovered",state:"snoozed",snoozed_until:"2099-01-01T00:00:00.000Z"});await db().insertInto("attention_incidents").values([open,snoozed]).execute();
    const inbox=new AttentionInbox(db());await inbox.recover("recovered");const first=await db().selectFrom("attention_incidents").selectAll().where("fingerprint","=","recovered").orderBy("id").execute();
    expect(first.every(row=>row.state==="resolved" && row.resolved_at!==null && row.snoozed_until===null)).toBe(true);await inbox.recover("recovered");await inbox.resolve(open.id);
    expect(await db().selectFrom("attention_incidents").selectAll().where("fingerprint","=","recovered").orderBy("id").execute()).toEqual(first);
  });
  it("reconciles all older health incidents and preserves a same-millisecond new occurrence",async()=>{
    const old=Array.from({length:601},()=>incident({source:"health-coach"})),active=incident({source:"health-coach"}),newer=incident({source:"health-coach",last_seen_at:"2026-01-02T00:00:00.000Z",occurrences:2}),unrelated=incident({source:"other"});
    await db().insertInto("attention_incidents").values([...old,active,newer,unrelated]).execute();
    await new AttentionInbox(db()).recoverAbsent("health-coach",[active.fingerprint],"2026-01-02T00:00:00.000Z");
    expect(Number((await db().selectFrom("attention_incidents").select(eb=>eb.fn.countAll<number>().as("n")).where("state","=","resolved").executeTakeFirstOrThrow()).n)).toBe(601);
    expect((await db().selectFrom("attention_incidents").select("state").where("id","=",newer.id).executeTakeFirstOrThrow()).state).toBe("open");expect((await db().selectFrom("attention_incidents").select("state").where("id","=",active.id).executeTakeFirstOrThrow()).state).toBe("open");
  });
  it("does not turn a failed client diagnostic read into a healthy empty result",async()=>{
    let calls=0;const broken=db().withPlugin({transformQuery(args){calls++;if(calls===2)throw new Error("Client diagnostic DB failure");return args.node;},async transformResult(args){return args.result;}});
    await expect(new HealthCoach(broken).diagnose()).rejects.toThrow("Client diagnostic DB failure");
  });
  it("keeps advertised retest reviewed/idempotent and legacy manual metadata writes currently authorized",async()=>{
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-attention-"))),runtime=createRuntime(db(),{dataDir:directory,pollMs:10000}),app=await buildApp({config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(row=>row.name==="mediarr_session")!.value}`;await runtime.mode.setObserve(false);
      const row=incident(),notAdvertised=incident({actions:JSON.stringify(["snooze"])});await db().insertInto("attention_incidents").values([row,notAdvertised]).execute();
      const endpoint=(id:string)=>`/api/v1/operations/attention/${id}/action`,get=async()=> (await app.inject({url:"/api/v1/operations/attention?state=open&limit=100",headers:{cookie}})).json();
      const initial=await get(),review=initial.incidents.find((item:{id:string})=>item.id===row.id),body={action:"retest",expectedRevision:review.revision,operationId:randomUUID()};
      expect((await app.inject({method:"POST",url:endpoint(row.id),headers:{cookie},payload:{action:"retest"}})).statusCode).toBe(400);
      const first=await app.inject({method:"POST",url:endpoint(row.id),headers:{cookie},payload:body});expect(first.statusCode,first.body).toBe(200);expect(attentionActionReceiptSchema.safeParse(first.json()).success).toBe(true);
      expect((await app.inject({method:"POST",url:endpoint(row.id),headers:{cookie},payload:body})).json()).toEqual(first.json());expect(await db().selectFrom("jobs").select("id").where("type","=","operations.sweep").execute()).toHaveLength(1);
      expect((await app.inject({method:"POST",url:endpoint(row.id),headers:{cookie},payload:{...body,action:"resolve"}})).statusCode).toBe(409);
      await db().updateTable("attention_incidents").set({occurrences:2}).where("id","=",row.id).execute();
      expect((await app.inject({method:"POST",url:endpoint(row.id),headers:{cookie},payload:{...body,operationId:randomUUID()}})).statusCode).toBe(409);
      const other=initial.incidents.find((item:{id:string})=>item.id===notAdvertised.id);expect((await app.inject({method:"POST",url:endpoint(other.id),headers:{cookie},payload:{...body,expectedRevision:other.revision,operationId:randomUUID()}})).statusCode).toBe(403);
      expect((await app.inject({method:"POST",url:`/api/v1/operations/attention/${notAdvertised.id}/resolve`,headers:{cookie}})).statusCode).toBe(200);
      const resolved=(await db().selectFrom("attention_incidents").select("resolved_at").where("id","=",notAdvertised.id).executeTakeFirstOrThrow()).resolved_at;
      expect((await app.inject({method:"POST",url:`/api/v1/operations/attention/${notAdvertised.id}/resolve`,headers:{cookie}})).statusCode).toBe(200);expect((await db().selectFrom("attention_incidents").select("resolved_at").where("id","=",notAdvertised.id).executeTakeFirstOrThrow()).resolved_at).toBe(resolved);
      await runtime.mode.setObserve(true);expect((await app.inject({method:"POST",url:`/api/v1/operations/attention/${row.id}/snooze`,headers:{cookie},payload:{hours:0.5}})).statusCode).toBe(503);await runtime.mode.setObserve(false);
      const authorize=runtime.authorizeDatabaseMutation.bind(runtime);vi.spyOn(runtime,"authorizeDatabaseMutation").mockImplementation(async(trx,op)=>{const grant=await authorize(trx,op);if(trx.isTransaction)await trx.updateTable("users").set({role:"operator"}).where("username","=","admin").execute();return grant;});
      expect((await app.inject({method:"POST",url:`/api/v1/operations/attention/${row.id}/resolve`,headers:{cookie}})).statusCode).toBe(403);expect((await db().selectFrom("attention_incidents").select("state").where("id","=",row.id).executeTakeFirstOrThrow()).state).toBe("open");
    }finally{await app.close();await runtime.stop();if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-attention-"))throw new Error("Unexpected Attention cleanup target");rmSync(directory,{recursive:true,force:true});}
  });
  it("holds Adult privacy authority through both private action guards (PostgreSQL conflict proof)",async()=>{
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-attention-"))),runtime=createRuntime(db(),{dataDir:directory,pollMs:10000}),app=await buildApp({config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(row=>row.name==="mediarr_session")!.value}`;await runtime.mode.setObserve(false);
      const admin=await db().selectFrom("users").select("id").where("username","=","admin").executeTakeFirstOrThrow();
      await db().insertInto("user_permissions").values({user_id:admin.id,permission:"adult",granted_by:admin.id,granted_at:nowIso()}).execute();
      await db().insertInto("app_settings").values({key:"adult.enabled",value:"1",updated_at:nowIso()}).onConflict(conflict=>conflict.column("key").doUpdateSet({value:"1"})).execute();
      const row=incident({privacy_scope:"adult"});await db().insertInto("attention_incidents").values(row).execute();
      let guards=0;const authorize=runtime.authorizeDatabaseMutation.bind(runtime);
      vi.spyOn(runtime,"authorizeDatabaseMutation").mockImplementation(async(trx,op)=>{
        const grant=await authorize(trx,op);
        if(op==="operations.attention.action"){
          guards++;
          if(isPostgresDb(trx)){
            // Separate transactions cannot acquire the locks required to revoke either authority.
            await expect(db().transaction().execute(async other=>{await other.selectFrom("user_permissions").select("permission").where("user_id","=",admin.id).where("permission","=","adult").forUpdate().noWait().execute();})).rejects.toMatchObject({code:"55P03"});
            await expect(db().transaction().execute(async other=>{await other.selectFrom("app_settings").select("key").where("key","=","adult.enabled").forUpdate().noWait().execute();})).rejects.toMatchObject({code:"55P03"});
          }
        }
        return grant;
      });
      const result=await app.inject({method:"POST",url:`/api/v1/operations/attention/${row.id}/action`,headers:{cookie},payload:{action:"retest",expectedRevision:projectAttentionIncident(row).revision,operationId:randomUUID()}});
      expect(result.statusCode,result.body).toBe(200);expect(guards).toBe(2);
      expect(await db().selectFrom("privacy_correlations").select("scope").where("correlation_id","=",`attention-action:${row.id}:${result.json().operationId}`).executeTakeFirstOrThrow()).toEqual({scope:"adult"});
    }finally{await app.close();await runtime.stop();if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-attention-"))throw new Error("Unexpected Attention cleanup target");rmSync(directory,{recursive:true,force:true});}
  });
  it("hides private incidents and rechecks Adult permission inside the owning action transaction",async()=>{
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),"mediarr-attention-"))),runtime=createRuntime(db(),{dataDir:directory,pollMs:10000}),app=await buildApp({config:loadConfig({MEDIARR_ENV:"test",MEDIARR_DATA_DIR:directory,MEDIARR_LOG_LEVEL:"error"}),dbHandle:context.handle,runtime,webDistDir:path.join(directory,"no-web")});
    try{
      const setup=await app.inject({method:"POST",url:"/api/v1/auth/setup",payload:{username:"admin",password:"correct-horse-battery"}}),cookie=`mediarr_session=${setup.cookies.find(row=>row.name==="mediarr_session")!.value}`;await runtime.mode.setObserve(false);
      const row=incident({privacy_scope:"adult"});await db().insertInto("attention_incidents").values(row).execute();
      const endpoint=`/api/v1/operations/attention/${row.id}/action`,body={action:"retest",expectedRevision:projectAttentionIncident(row).revision,operationId:randomUUID()};
      expect((await app.inject({method:"POST",url:endpoint,headers:{cookie},payload:body})).statusCode).toBe(404);
      const admin=await db().selectFrom("users").select("id").where("username","=","admin").executeTakeFirstOrThrow();
      await db().insertInto("user_permissions").values({user_id:admin.id,permission:"adult",granted_by:admin.id,granted_at:nowIso()}).execute();await db().insertInto("app_settings").values({key:"adult.enabled",value:"1",updated_at:nowIso()}).onConflict(conflict=>conflict.column("key").doUpdateSet({value:"1"})).execute();
      const authorize=runtime.authorizeDatabaseMutation.bind(runtime);vi.spyOn(runtime,"authorizeDatabaseMutation").mockImplementation(async(trx,op)=>{const grant=await authorize(trx,op);if(trx.isTransaction)await trx.deleteFrom("user_permissions").where("user_id","=",admin.id).where("permission","=","adult").execute();return grant;});
      expect((await app.inject({method:"POST",url:endpoint,headers:{cookie},payload:body})).statusCode).toBe(404);expect(await db().selectFrom("jobs").select("id").where("type","=","operations.sweep").execute()).toEqual([]);
    }finally{await app.close();await runtime.stop();if(path.dirname(directory)!==realpathSync(tmpdir()) || !path.basename(directory).startsWith("mediarr-attention-"))throw new Error("Unexpected Attention cleanup target");rmSync(directory,{recursive:true,force:true});}
  });

});
