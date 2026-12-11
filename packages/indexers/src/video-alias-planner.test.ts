import { randomUUID } from "node:crypto";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { testDialects,type TestDbContext } from "@mediarr/database/testing";
import { nowIso,type IndexersTable } from "@mediarr/database";
import { SearchPlanner } from "./planner.js";
import type { IndexerClient } from "./types.js";

describe.each(await testDialects())("bounded explicit video alias queries [$name]",({create})=>{
  let context:TestDbContext;beforeEach(async()=>{context=await create();});afterEach(async()=>context.cleanup());
  async function indexer(){const row:IndexersTable={id:randomUUID(),name:`Alias ${randomUUID()}`,enabled:1,protocol:"torznab",priority:0,url:"https://fixture.invalid",api_key:null,categories:"[]",definition_id:null,settings:"{}",request_delay_ms:null,rate_limit_per_hour:null,query_limit_per_day:null,grab_limit_per_day:null,minimum_seeders:null,seed_ratio:null,seed_time_minutes:null,pack_seed_time_minutes:null,proxy:null,created_at:nowIso(),updated_at:nowIso()};await context.handle.db.insertInto("indexers").values(row).execute();return row;}
  function client(search:IndexerClient["search"]):IndexerClient{return {search,fetchCapabilities:async()=>({search:{available:true,params:["q"]},movieSearch:{available:false,params:[]},tvSearch:{available:false,params:[]},musicSearch:{available:false,params:[]},bookSearch:{available:false,params:[]},categories:[]})};}
  it("searches an explicit provider absolute episode without inventing seasonal parameters", async () => {
    const row = await indexer(), send = vi.fn<IndexerClient["search"]>(async () => []), planner = new SearchPlanner(context.handle.db, () => client(send));
    await planner.search({ domain: "series", granularity: "episode", title: "Canonical", absoluteEpisode: 13, aliases: ["Alias"] }, [row], { fresh: true });
    expect(send.mock.calls.map(([query]) => query)).toEqual([{ mode: "search", q: "Canonical 013" }, { mode: "search", q: "Alias 013" }]);
    const caps = await client(send).fetchCapabilities();
    expect(planner.buildQueries({ domain: "series", granularity: "episode", title: "Canonical", absoluteEpisode: 13, season: 0 }, caps)).toEqual([]);
  });
  it("physically reaches the third reviewed alias after earlier empty fallbacks",async()=>{
    const row=await indexer(),queries:string[]=[],planner=new SearchPlanner(context.handle.db,()=>client(async query=>{queries.push(query.q??"");return [];}));
    const result=await planner.search({domain:"movie",granularity:"item",title:"Canonical",year:2020,aliases:["First","Second","Third"],aliasQueryLimit:20},[row],{fresh:true});
    expect(queries).toEqual(["Canonical 2020","First 2020","Second 2020","Third 2020"]);expect(result.searchComplete).toBe(true);
  });
  it("retains the historical two-alias default for non-video callers",async()=>{
    const row=await indexer(),send=vi.fn<IndexerClient["search"]>(async()=>[]),planner=new SearchPlanner(context.handle.db,()=>client(send));
    await planner.search({domain:"music",granularity:"item",title:"Canonical",aliases:["First","Second","Third"]},[row],{fresh:true});expect(send).toHaveBeenCalledTimes(3);
  });
  it.each([[Infinity,3],[NaN,3],[-1,1],[0,1],[999999,21]] as const)("bounds unsafe alias limit %s to %s total physical requests",async(limit,total)=>{
    const row=await indexer(),send=vi.fn<IndexerClient["search"]>(async()=>[]),planner=new SearchPlanner(context.handle.db,()=>client(send));
    await planner.search({domain:"movie",granularity:"item",title:"Canonical",aliases:Array.from({length:100},(_,n)=>`Alias ${n}`),aliasQueryLimit:limit},[row],{fresh:true});expect(send).toHaveBeenCalledTimes(total);
  });
  it("does not spend quota on blank, canonical or normalized duplicate aliases",async()=>{
    const row=await indexer(),send=vi.fn<IndexerClient["search"]>(async()=>[]),planner=new SearchPlanner(context.handle.db,()=>client(send));
    await planner.search({domain:"movie",granularity:"item",title:"Canonical",aliases:[" canonical ","Translated  Title"," translated title "," ","X".repeat(201)],aliasQueryLimit:20},[row],{fresh:true});
    expect(send).toHaveBeenCalledTimes(2);expect((send.mock.calls[1]?.[0] as {q?:string})?.q).toBe("Translated Title");
  });
});
