import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { readProfileReferences } from "./profileReferences.js";

describe.each(await testDialects())("Typed profile provenance [$name]", ({ create }) => {
  let ctx: TestDbContext;
  const id = "quality-evidence";
  const now = "2026-10-10T00:00:00.000Z";
  beforeEach(async () => {
    ctx = await create();
    await ctx.handle.db
      .insertInto("quality_profiles")
      .values({
        id,
        name: id,
        items: "[]",
        cutoff: "SD",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: now,
        updated_at: now,
      })
      .execute();
  });
  afterEach(async () => ctx.cleanup());

  async function report(mode: "preview" | "apply" | "files-preview", plan: unknown) {
    await ctx.handle.db
      .insertInto("migration_reports")
      .values({
        id: randomUUID(),
        source_app: "radarr",
        source_version: "fixture",
        source_location: "fixture",
        mode,
        plan: typeof plan === "string" ? plan : JSON.stringify(plan),
        result: null,
        created_at: now,
        plan_hash: "fixture",
      })
      .execute();
  }
  async function event(type: string, payload: unknown) {
    await ctx.handle.db
      .insertInto("events")
      .values({
        id: randomUUID(),
        type,
        payload: typeof payload === "string" ? payload : JSON.stringify(payload),
        occurred_at: now,
        correlation_id: null,
        resource_ref: null,
        job_id: null,
      })
      .execute();
  }
  async function metadata(candidate: boolean, value: string, field = "importList:fixture") {
    const identity = await new MovieRepository(ctx.handle.db).create({ title: "Evidence" });
    const row = {
      identity_id: identity,
      field,
      value,
      source_provider: "import-list",
      fetched_at: now,
      confidence: 1,
    };
    if (candidate)
      await ctx.handle.db
        .insertInto("metadata_field_candidates")
        .values({ ...row, id: randomUUID() })
        .execute();
    else
      await ctx.handle.db
        .insertInto("metadata_fields")
        .values({ ...row, source_id: null, locked: 1, locked_at: now, stale: 1 })
        .execute();
  }

  it("counts both typed migration paths once per report and separates preview intent from apply history", async () => {
    const targetProfile = { id };
    const item = { kind: "quality-profile", payload: { targetProfile } };
    await report("preview", {
      items: [item, item],
      options: { arrProfileAssignments: [{ target: targetProfile }] },
    });
    await report("preview", {
      items: [],
      options: { arrProfileAssignments: [{ target: targetProfile }] },
    });
    await report("apply", { items: [item] });
    await report("preview", {
      items: [
        { kind: "quality-profile", payload: { name: id, targetProfile: { id: "unrelated" } } },
      ],
    });
    await report("files-preview", "not a quality migration plan");
    const before = await ctx.handle.db
      .selectFrom("migration_reports")
      .selectAll()
      .orderBy("id")
      .execute();
    const result = await readProfileReferences(ctx.handle.db, id);
    expect(result.counts).toMatchObject({ migration_previews: 2, migration_history: 1 });
    expect(result.deletionAvailable).toBe(false);
    expect(
      await ctx.handle.db.selectFrom("migration_reports").selectAll().orderBy("id").execute()
    ).toEqual(before);
  });

  it("counts only typed import-list values and candidates, including locked and stale provenance", async () => {
    await metadata(false, JSON.stringify({ qualityProfileId: id }));
    await metadata(true, JSON.stringify({ qualityProfileId: id }));
    await metadata(
      false,
      JSON.stringify({ qualityProfileId: "unrelated", representationProfileId: id })
    );
    await metadata(false, JSON.stringify({ qualityProfileId: id }), "title");
    await metadata(false, JSON.stringify({ qualityProfileId: null }));
    expect((await readProfileReferences(ctx.handle.db, id)).counts).toMatchObject({
      import_list_metadata: 1,
      import_list_candidates: 1,
    });
  });

  it("preserves recovery selection evidence and ignores unrelated audit payloads", async () => {
    for (const type of [
      "recovery.movie.reconstructed",
      "recovery.series.reconstructed",
      "recovery.series.pack.reconstructed",
    ])
      await event(type, { selection: { qualityProfileId: id } });
    await event("policy.profile.created", { selection: { qualityProfileId: id } });
    await event("recovery.movie.reconstructed", {
      selection: { qualityProfileId: null, representationProfileId: id },
    });
    const before = await ctx.handle.db.selectFrom("events").selectAll().orderBy("id").execute();
    expect((await readProfileReferences(ctx.handle.db, id)).counts.reconstruction_history).toBe(3);
    expect(await ctx.handle.db.selectFrom("events").selectAll().orderBy("id").execute()).toEqual(
      before
    );
  });

  it.each([
    "migration_previews",
    "migration_history",
    "import_list_metadata",
    "import_list_candidates",
    "reconstruction_history",
  ])("reports malformed %s evidence as unknown rather than zero", async (category) => {
    if (category === "migration_previews") await report("preview", "{");
    else if (category === "migration_history")
      await report("apply", {
        items: [{ kind: "quality-profile", payload: { targetProfile: {} } }],
      });
    else if (category === "import_list_metadata") await metadata(false, "[]");
    else if (category === "import_list_candidates")
      await metadata(true, JSON.stringify({ qualityProfileId: 42 }));
    else await event("recovery.movie.reconstructed", { selection: {} });
    expect((await readProfileReferences(ctx.handle.db, id)).counts[category]).toBeNull();
  });

  it.each([
    "migration_previews",
    "migration_history",
    "import_list_metadata",
    "import_list_candidates",
    "reconstruction_history",
  ])("suppresses oversized UTF-8 %s data in SQL before the driver returns it", async (category) => {
    const evidence = {
      items: [],
      qualityProfileId: id,
      selection: { qualityProfileId: id },
      padding: "\u00e9".repeat(150_000),
    };
    if (category === "migration_previews") await report("preview", evidence);
    else if (category === "migration_history") await report("apply", evidence);
    else if (category === "import_list_metadata") await metadata(false, JSON.stringify(evidence));
    else if (category === "import_list_candidates") await metadata(true, JSON.stringify(evidence));
    else await event("recovery.movie.reconstructed", evidence);
    const seen: unknown[] = [];
    const observed = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        seen.push(...result.rows);
        return result;
      },
    });
    expect((await readProfileReferences(observed, id)).counts[category]).toBeNull();
    expect(JSON.stringify(seen)).not.toContain("\u00e9".repeat(100));
  });

  it("bounds migration array work and aggregate JSON bytes without returning partial counts", async () => {
    await report("preview", { items: Array.from({ length: 10_001 }, () => ({ kind: "tag" })) });
    expect((await readProfileReferences(ctx.handle.db, id)).counts.migration_previews).toBeNull();
    await ctx.handle.db.deleteFrom("migration_reports").execute();
    for (let index = 0; index < 9; index++)
      await report("preview", { items: [], padding: "x".repeat(240_000) });
    expect((await readProfileReferences(ctx.handle.db, id)).counts.migration_previews).toBeNull();
  });

  it("allows the migration row boundary but reports unknown after an overflow", async () => {
    for (let start = 0; start < 2000; start += 100) {
      await ctx.handle.db
        .insertInto("migration_reports")
        .values(
          Array.from({ length: 100 }, () => ({
            id: randomUUID(),
            source_app: "radarr",
            source_version: "fixture",
            source_location: "fixture",
            mode: "preview" as const,
            plan: JSON.stringify({ items: [] }),
            result: null,
            created_at: now,
            plan_hash: "fixture",
          }))
        )
        .execute();
    }
    expect((await readProfileReferences(ctx.handle.db, id)).counts.migration_previews).toBe(0);
    await report("preview", { items: [] });
    expect((await readProfileReferences(ctx.handle.db, id)).counts.migration_previews).toBeNull();
  });
});
