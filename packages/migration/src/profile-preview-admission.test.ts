import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { readArrProfileTarget, profileFingerprint, type ProfilePayload } from "./arr-profile-policy.js";
import { applyPlan, storeReport } from "./apply.js";
import type { MigrationPlan } from "./types.js";

let ctx: TestDbContext;
const id = "preview-quality";
const now = "2026-10-10T00:00:00.000Z";
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  await ctx.handle.db.insertInto("quality_profiles").values({
    id, name: "Preview quality", items: JSON.stringify(["WEBDL-1080p"]), cutoff: "WEBDL-1080p", quality_groups: null,
    upgrades_allowed: 1, min_format_score: 0, cutoff_format_score: null, format_scores: "{}", size_limits: "{}", created_at: now, updated_at: now,
  }).execute();
});
afterEach(async () => ctx.cleanup());

async function plan(includeItem: boolean): Promise<MigrationPlan> {
  const target = await readArrProfileTarget(ctx.handle.db, id);
  const source = { key: "fixture-source", app: "radarr", location: "fixture", sourceId: 1, fingerprint: "fixture" };
  return {
    source: { app: "radarr", version: "fixture", location: "fixture" },
    items: includeItem ? [{ kind: "quality-profile", name: "Donor profile", action: "skip-exists", provenance: "fixture", payload: { targetProfile: target } }] : [],
    options: { arrProfileAssignments: [{ source, target: { id, revision: target.revision } }] },
    unsupported: [], conflicts: [],
  };
}

it.each([false, true])("refuses to retain a new preview whose target disappeared (item present: %s)", async (includeItem) => {
  const draft = await plan(includeItem);
  await ctx.handle.db.deleteFrom("quality_profiles").where("id", "=", id).execute();
  await expect(storeReport(ctx.handle.db, draft, "preview", null)).rejects.toThrow();
  expect(await ctx.handle.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
});

it("rejects a changed native target revision before retaining the preview", async () => {
  const draft = await plan(true);
  await ctx.handle.db.updateTable("quality_profiles").set({ name: "Changed after preview planning" }).where("id", "=", id).execute();
  await expect(storeReport(ctx.handle.db, draft, "preview", null)).rejects.toThrow(/changed|review/i);
  expect(await ctx.handle.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
});

it("retains completed apply history even when its historical target disappeared", async () => {
  const draft = await plan(true);
  await ctx.handle.db.deleteFrom("quality_profiles").where("id", "=", id).execute();
  const report = await storeReport(ctx.handle.db, draft, "apply", { created: 0, merged: 0, skipped: 1, failed: [], counts: {} });
  expect(await ctx.handle.db.selectFrom("migration_reports").select("mode").where("id", "=", report).executeTakeFirst()).toEqual({ mode: "apply" });
});

it("admits both evidence forms without changing the target revision", async () => {
  const draft = await plan(true);
  const before = await readArrProfileTarget(ctx.handle.db, id);
  const report = await storeReport(ctx.handle.db, draft, "preview", null);
  expect(await readArrProfileTarget(ctx.handle.db, id)).toEqual(before);
  expect(await ctx.handle.db.selectFrom("migration_reports").select("mode")
    .where("id", "=", report).executeTakeFirst()).toEqual({ mode: "preview" });
});

it.each(["valid", "missing", "changed"])("checks item-only target evidence: %s", async (state) => {
  const draft = await plan(true);
  delete draft.options;
  if (state === "missing") await ctx.handle.db.deleteFrom("quality_profiles").where("id", "=", id).execute();
  if (state === "changed") {
    const payload = draft.items[0]!.payload as { targetProfile: { name: string } };
    payload.targetProfile.name = "Forged display name with otherwise current revision";
  }
  if (state === "valid") await expect(storeReport(ctx.handle.db, draft, "preview", null)).resolves.toEqual(expect.any(String));
  else {
    await expect(storeReport(ctx.handle.db, draft, "preview", null)).rejects.toThrow();
    expect(await ctx.handle.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
  }
});

it.each(["option", "item"])("does not deduplicate conflicting %s revisions for one target", async (kind) => {
  const draft = await plan(true);
  if (kind === "option") {
    const original = draft.options!.arrProfileAssignments![0]!;
    draft.options!.arrProfileAssignments!.push({ ...original, target: { id, revision: "0".repeat(64) } });
  } else {
    const other = structuredClone(draft.items[0]!);
    (other.payload as { targetProfile: { revision: string } }).targetProfile.revision = "0".repeat(64);
    draft.items.push(other);
  }
  await expect(storeReport(ctx.handle.db, draft, "preview", null)).rejects.toThrow(/changed|review/i);
  expect(await ctx.handle.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
});

it("rejects archived targets even when their profile row is unchanged", async () => {
  const draft = await plan(true);
  await ctx.handle.db.insertInto("app_settings")
    .values({ key: `policy.profile.archived:${id}`, value: now, updated_at: now }).execute();
  await expect(storeReport(ctx.handle.db, draft, "preview", null)).rejects.toThrow(/archived|review/i);
  expect(await ctx.handle.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
});

it.each(["option", "item"])("fails closed on malformed explicit %s evidence", async (kind) => {
  const draft = await plan(true);
  if (kind === "option") Object.assign(draft.options!.arrProfileAssignments![0]!, { target: null });
  else Object.assign(draft.items[0]!.payload as object, { targetProfile: null });
  await expect(storeReport(ctx.handle.db, draft, "preview", null)).rejects.toThrow();
  expect(await ctx.handle.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
});

it("keeps preview storage inside its caller's rollback", async () => {
  const draft = await plan(true);
  await expect(ctx.handle.db.transaction().execute(async (trx) => {
    const report = await storeReport(trx, draft, "preview", null);
    expect(await trx.selectFrom("migration_reports").select("id").where("id", "=", report).executeTakeFirst()).toEqual({ id: report });
    throw new Error("fixture caller rollback");
  })).rejects.toThrow("fixture caller rollback");
  expect(await ctx.handle.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
});

it("locks policy, config and every distinct profile in sorted order before storing", async () => {
  const db = ctx.handle.db;
  const original = await db.selectFrom("quality_profiles").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  await db.insertInto("quality_profiles").values({ ...original, id: "aaa-quality", name: "Earlier quality" }).execute();
  const draft = await plan(true);
  const earlier = await readArrProfileTarget(db, "aaa-quality");
  draft.options!.arrProfileAssignments!.push({
    source: draft.options!.arrProfileAssignments![0]!.source,
    target: { id: earlier.id, revision: earlier.revision },
  });
  await db.insertInto("app_settings").values({ key: "fixture.lock-order", value: "", updated_at: now }).execute();
  await sql`create trigger witness_config_order after update on app_settings
    when new.key in ('config.customFormatsLock','representation.config.write-lock')
    begin update app_settings set value = value || new.key || ';' where key = 'fixture.lock-order'; end`.execute(db);
  await sql`create trigger witness_profile_order after update of updated_at on quality_profiles
    begin update app_settings set value = value || new.id || ';' where key = 'fixture.lock-order'; end`.execute(db);
  await sql`create trigger witness_report_order before insert on migration_reports
    begin update app_settings set value = value || 'report;' where key = 'fixture.lock-order'; end`.execute(db);
  await storeReport(db, draft, "preview", null);
  expect((await db.selectFrom("app_settings").select("value").where("key", "=", "fixture.lock-order").executeTakeFirstOrThrow()).value)
    .toBe(`config.customFormatsLock;representation.config.write-lock;aaa-quality;${id};report;`);
});

async function mediaPlan(explicit: boolean, domain: "movie" | "series", mediaId: number): Promise<MigrationPlan> {
  const payload: ProfilePayload = {
    name: "Preview quality", allowed: ["WEBDL-1080p"], cutoff: "WEBDL-1080p",
    minFormatScore: 0, cutoffFormatScore: null, upgradesAllowed: true,
    formatScores: {}, sizeLimits: {}, qualityGroups: null,
  };
  const source = { key: "fixture-source", app: "radarr", location: "fixture", sourceId: 1, fingerprint: profileFingerprint(payload) };
  payload.sourceProfile = source;
  if (explicit) payload.targetProfile = await readArrProfileTarget(ctx.handle.db, id);
  return {
    source: { app: "radarr", version: "fixture", location: "fixture" }, unsupported: [], conflicts: [],
    items: [
      { kind: "quality-profile", name: payload.name, action: "skip-exists", provenance: "fixture", payload },
      { kind: domain, name: `Media ${mediaId}`, action: "create", provenance: "fixture", payload: {
        title: `Media ${mediaId}`, monitored: true, sourceProfile: source,
        ...(domain === "movie" ? { tmdbId: String(mediaId) } : { tvdbId: String(mediaId), seasons: [], episodes: [] }),
      } },
    ],
  };
}

for (const explicit of [false, true]) {
  for (const domain of ["movie", "series"] as const) {
    it(`admits a ${domain} binding before identity writes when reusing a configuration (explicit: ${explicit})`, async () => {
      const db = ctx.handle.db;
      expect((await applyPlan(db, await mediaPlan(explicit, domain, 1))).failed).toEqual([]);
      const next = await mediaPlan(explicit, domain, 2);
      const configurations = await db.selectFrom("representation_profiles").selectAll().execute();
      await sql`create trigger witness_profile_admission after update of updated_at on quality_profiles
        begin insert into app_settings(key,value,updated_at) values ('fixture.profile-admitted','1','fixture'); end`.execute(db);
      await sql`create trigger require_profile_admission before insert on media_identities
        when not exists(select 1 from app_settings where key = 'fixture.profile-admitted')
        begin select raise(abort, 'profile admission must precede identity creation'); end`.execute(db);
      expect((await applyPlan(db, next)).failed).toEqual([]);
      expect(await db.selectFrom("representation_profiles").selectAll().execute()).toEqual(configurations);
      expect(await db.selectFrom(domain === "movie" ? "movies" : "series").select("identity_id").execute()).toHaveLength(2);
    });

    it(`revalidates the selected ${domain} profile after admission and rolls back drift (explicit: ${explicit})`, async () => {
      const db = ctx.handle.db;
      expect((await applyPlan(db, await mediaPlan(explicit, domain, 1))).failed).toEqual([]);
      const next = await mediaPlan(explicit, domain, 2);
      const identities = await db.selectFrom("media_identities").selectAll().execute();
      const aliases = await db.selectFrom("external_aliases").selectAll().execute();
      const profiles = await db.selectFrom("quality_profiles").selectAll().execute();
      await sql`create trigger drift_admitted_profile after update of updated_at on quality_profiles
        begin update quality_profiles set min_format_score = min_format_score + 1 where id = new.id; end`.execute(db);
      const result = await applyPlan(db, next);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]!.kind).toBe(domain);
      expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(identities);
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
      expect(await db.selectFrom("quality_profiles").selectAll().execute()).toEqual(profiles);
    });

    it(`rolls back ${domain} identities if the existing configuration is incompatible (explicit: ${explicit})`, async () => {
      const db = ctx.handle.db;
      expect((await applyPlan(db, await mediaPlan(explicit, domain, 1))).failed).toEqual([]);
      const next = await mediaPlan(explicit, domain, 2);
      await db.updateTable("representation_profiles").set({ slots: "[]" }).execute();
      const identities = await db.selectFrom("media_identities").selectAll().execute();
      const aliases = await db.selectFrom("external_aliases").selectAll().execute();
      const configurations = await db.selectFrom("representation_profiles").selectAll().execute();
      const result = await applyPlan(db, next);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]!.error).toMatch(/representation profile differs/i);
      expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(identities);
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
      expect(await db.selectFrom("representation_profiles").selectAll().execute()).toEqual(configurations);
    });
  }
}
