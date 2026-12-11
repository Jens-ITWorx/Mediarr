import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe,expect,it } from "vitest";
import { isPostgresDb,sql } from "./index.js";
import { testDialects } from "./testing.js";
import { down,up } from "./migrations/0152_decision_snapshot_recent_index.js";

describe.each(await testDialects())("recent decision snapshot index [$name]",({create})=>{
  it("registers the timestamp/id index and preserves recorded history across down/up",async()=>{
    const {handle,cleanup}=await create();
    try{
      const db=handle.db,schema=db as unknown as Kysely<unknown>;
      const columns=async()=>{
        if(isPostgresDb(db)){
          const result=await sql<{definition:string}>`select indexdef definition from pg_indexes where schemaname=current_schema() and indexname='decision_snapshots_recent_idx'`.execute(db);
          expect(result.rows).toHaveLength(1);expect(result.rows[0]?.definition).toMatch(/\(decided_at, id\)/);
        }else{
          const result=await sql<{name:string}>`pragma index_info('decision_snapshots_recent_idx')`.execute(db);
          expect(result.rows.map(row=>row.name)).toEqual(["decided_at","id"]);
        }
      };
      await columns();
      await db.insertInto("decision_snapshots").values({id:randomUUID(),resource_ref:null,search_attempt_id:null,profile_id:null,config_fingerprint:"fixture",candidates:'[{"title":"retained"}]',winner_title:null,decided_at:"2026-11-01T00:00:00.000Z",correlation_id:randomUUID(),policy:null,policy_version:null,ranking:null,inputs:null}).execute();
      const before=await db.selectFrom("decision_snapshots").selectAll().execute();
      await down(schema);expect(await db.selectFrom("decision_snapshots").selectAll().execute()).toEqual(before);
      await up(schema);await columns();expect(await db.selectFrom("decision_snapshots").selectAll().execute()).toEqual(before);
    }finally{await cleanup();}
  });
});
