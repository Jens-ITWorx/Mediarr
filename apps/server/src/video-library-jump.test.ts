import { afterEach, describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { createPostgresTestDb, createSqliteTestDb } from "@mediarr/database/testing";
import { requestSchema_2add62fb0b, videoLibraryJumpIndexSchema } from "@mediarr/contracts/requests/library";
import { readVideoLibraryJumpIndex, resolveVideoLibraryJump } from "./services/videoLibraryJump.js";

for (const dialect of ["sqlite", "postgres"] as const) describe.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(`video library jump (${dialect})`, () => {
 let ctx: Awaited<ReturnType<typeof createSqliteTestDb>> | undefined;
 afterEach(async()=>{const finished=ctx;ctx=undefined;await finished?.cleanup();});
 it("indexes a narrowed sorted set beyond 500 rows and resolves aligned prior-page offsets",async()=>{
  const fixture=dialect==="sqlite"?await createSqliteTestDb():await createPostgresTestDb();if(!fixture)throw new Error("PostgreSQL fixture unavailable");ctx=fixture;
  const values=sql`with recursive nums(n) as (select 0 union all select n+1 from nums where n<519) select 'id-' || cast(n as text) as identity_id,case when n<2 then 'Alpha' else 'Film ' || cast(n as text) end as sort_title,2000+(n%30) as year from nums`;
  const index=await readVideoLibraryJumpIndex(ctx.handle.db,sql`select * from (${values}) narrowed where identity_id not like 'id-519'`,"letter","title","asc");
  expect(index.state).toBe("ready");if(index.state!=="ready")return;
  expect(index.total).toBe(519);expect(index.buckets.reduce((n,b)=>n+b.count,0)).toBe(519);
  const a=index.buckets.find(b=>b.token==="A")!;expect(a.count).toBe(2);expect(a.firstOffset).toBe(0);expect(a.targetId).toBe("id-0");
  expect(resolveVideoLibraryJump(index,"letter","A",20)).toMatchObject({state:"positioned",offset:0,firstOffset:0,targetId:"id-0",count:2});
  expect(resolveVideoLibraryJump(index,"letter","Z",20)).toMatchObject({state:"unavailable",offset:0,firstOffset:null});
 });
 it("classifies ASCII digits, punctuation, Unicode and whitespace-only values; preserves descending year ordering",async()=>{
  const fixture=dialect==="sqlite"?await createSqliteTestDb():await createPostgresTestDb();if(!fixture)throw new Error("PostgreSQL fixture unavailable");ctx=fixture;
  const rows=[["a","  ",null],["b","Éclair",2020],["c","#Film",2200],["d","7th",null],["e","Alpha",1901]] as const;
  const values=rows.map(([id,title,year])=>sql`select ${id} as identity_id,${title} as sort_title,${year} as year`).reduce((a,b)=>sql`${a} union all ${b}`);
  const letters=await readVideoLibraryJumpIndex(ctx.handle.db,values,"letter","title","asc");if(letters.state!=="ready")throw new Error("unexpected unsupported index");
  expect(letters.buckets.map(b=>b.token).sort()).toEqual(["0-9","A","other","unknown"]);
  const years=await readVideoLibraryJumpIndex(ctx.handle.db,values,"decade","year","desc");if(years.state!=="ready")throw new Error("unexpected unsupported index");
  expect(years.buckets.reduce((n,b)=>n+b.count,0)).toBe(rows.length);expect(years.buckets.map(b=>b.token).sort()).toEqual(["1900","2020","other","unknown"]);
  const nativeYearOrder=(await sql<{identity_id:string}>`select identity_id from (${values}) v order by year desc,sort_title asc,identity_id asc`.execute(ctx.handle.db)).rows;
  for(const bucket of years.buckets){
   const ids=bucket.token==="unknown"?["a","d"]:bucket.token==="other"?["c"]:bucket.token==="2020"?["b"]:["e"];
   const first=nativeYearOrder.findIndex(row=>ids.includes(row.identity_id));
   expect(bucket).toMatchObject({firstOffset:first,targetId:nativeYearOrder[first]!.identity_id,count:ids.length});
  }
 });
 it("keeps complete counts while allowing a bucket to recur in noncontiguous ordinal runs",async()=>{
  const fixture=dialect==="sqlite"?await createSqliteTestDb():await createPostgresTestDb();if(!fixture)throw new Error("PostgreSQL fixture unavailable");ctx=fixture;
  const values=[["upper-a","A"],["upper-b","B"],["lower-a","a"]] as const;
  // Exercise a genuinely noncontiguous A bucket under an explicit fixture collation. Production
  // keeps the listing's own native collation rather than inventing a different jump-only order.
  const source=values.map(([id,title])=>sql`select ${id} as identity_id,${dialect==="postgres"?sql`${title}::text collate "C"`:sql`${title} collate binary`} as sort_title,null as year`).reduce((a,b)=>sql`${a} union all ${b}`);
  expect((await sql<{identity_id:string}>`select identity_id from (${source}) v order by sort_title asc,sort_title asc,identity_id asc`.execute(ctx.handle.db)).rows.map(row=>row.identity_id)).toEqual(["upper-a","upper-b","lower-a"]);
  const index=await readVideoLibraryJumpIndex(ctx.handle.db,source,"letter","title","asc");if(index.state!=="ready")throw new Error("unexpected unsupported index");
  const a=index.buckets.find(bucket=>bucket.token==="A")!;
  expect(a).toMatchObject({count:2,firstOffset:0,targetId:"upper-a"});
  expect(index.buckets.reduce((sum,bucket)=>sum+bucket.count,0)).toBe(index.total);
  expect(videoLibraryJumpIndexSchema.safeParse(index).success).toBe(true);
  const nativeSource=values.map(([id,title])=>sql`select ${id} as identity_id,${title} as sort_title,null as year`).reduce((a,b)=>sql`${a} union all ${b}`);
  const nativeOrder=(await sql<{identity_id:string}>`select identity_id from (${nativeSource}) v order by sort_title asc,sort_title asc,identity_id asc`.execute(ctx.handle.db)).rows;
  const nativeIndex=await readVideoLibraryJumpIndex(ctx.handle.db,nativeSource,"letter","title","asc");if(nativeIndex.state!=="ready")throw new Error("Expected native collation index");
  const firstA=nativeOrder.findIndex(row=>row.identity_id.endsWith("-a"));
  expect(nativeIndex.buckets.find(bucket=>bucket.token==="A")).toMatchObject({count:2,firstOffset:firstA,targetId:nativeOrder[firstA]!.identity_id});
 });
 it("classifies valid text years without casting malformed or oversized manual evidence",async()=>{
  const fixture=dialect==="sqlite"?await createSqliteTestDb():await createPostgresTestDb();if(!fixture)throw new Error("PostgreSQL fixture unavailable");ctx=fixture;
  const examples=[
   ["1980","1980"],["00001989","1980"],["1800","1800"],["2199","2190"],
   ["1799","other"],["2200","other"],["-1980","other"],["0","other"],["9".repeat(400),"other"],
   [null,"unknown"],["","unknown"],["1980.5","unknown"],["1980.0","unknown"],["1.98e3","unknown"],["1980x","unknown"],["-","unknown"],
  ] as const;
  for(const [year,expected] of examples){
   const source=sql`select 'manual' as identity_id,'Manual title' as sort_title,${year} as year`;
   const index=await readVideoLibraryJumpIndex(ctx.handle.db,source,"decade","year","asc");
   expect(index.state).toBe("ready");if(index.state!=="ready")throw new Error("Expected complete year index");
   expect(index.buckets).toEqual([{token:expected,count:1,firstOffset:0,targetId:"manual"}]);
  }
 });
 it("returns a complete empty index without inventing a target", async () => {
  const fixture=dialect==="sqlite"?await createSqliteTestDb():await createPostgresTestDb();if(!fixture)throw new Error("PostgreSQL fixture unavailable");ctx=fixture;
  const empty=sql`select 'none' as identity_id,'None' as sort_title,2000 as year where 1=0`;
  const index=await readVideoLibraryJumpIndex(ctx.handle.db,empty,"letter","title","asc");
  expect(index).toEqual({state:"ready",kind:"letter",sort:"title",order:"asc",total:0,buckets:[],complete:true});
  expect(resolveVideoLibraryJump(index,"letter","A",100)).toMatchObject({state:"unavailable",count:0,targetId:null,offset:0});
 });
 it("uses sort-compatible default kinds and accepts only unambiguous decade hints",()=>{
  expect(videoLibraryJumpIndexSchema.safeParse({state:"ready",kind:"letter",sort:"year",order:"asc",total:0,buckets:[],complete:true}).success).toBe(false);
  expect(requestSchema_2add62fb0b.parse({sort:"year",jumpDecade:"other"}).jumpDecade).toBe("other");
  expect(requestSchema_2add62fb0b.parse({sort:"year",jumpDecade:"unknown"}).jumpDecade).toBe("unknown");
  expect(requestSchema_2add62fb0b.parse({sort:"year",jumpDecade:"1980"}).jumpDecade).toBe(1980);
  for(const token of ["1.98e3","1981"," 1980","1980.0"]) expect(requestSchema_2add62fb0b.safeParse({jumpDecade:token}).success).toBe(false);
 });
});
