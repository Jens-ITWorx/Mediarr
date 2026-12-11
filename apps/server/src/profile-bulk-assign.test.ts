import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { readBulkAssignCandidates, setupUsesProfile } from "./services/profileBulkAssign.js";

describe("ST017 bulk-assign candidates for a quality profile", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());

  it("recognises setups whose slots route to the profile", () => {
    expect(setupUsesProfile(JSON.stringify([{ key: "1080p", qualityProfileId: "q1" }]), "q1")).toBe(true);
    expect(setupUsesProfile(JSON.stringify([{ key: "1080p", qualityProfileId: "q2" }]), "q1")).toBe(false);
    expect(setupUsesProfile("not json", "q1")).toBe(false);
  });

  it("lists the setups using the profile and filters titles by current setup, tag and year", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const setup = (id: string, name: string, qualityProfileId: string) =>
      db
        .insertInto("representation_profiles")
        .values({
          id,
          name,
          domain: "movie",
          slots: JSON.stringify([{ key: "main", label: "Main", qualityProfileId, rootFolderId: null, clientTag: null, required: true }]),
          is_default: 0,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
    await setup("setup-hd", "HD", "q-hd");
    await setup("setup-uhd", "UHD", "q-uhd");
    const movies = new MovieRepository(db);
    const old = await movies.create({ title: "Old Film", year: 1990 });
    const recent = await movies.create({ title: "Recent Film", year: 2020 });
    const tagged = await movies.create({ title: "Tagged Film", year: 2021 });
    await db.updateTable("movies").set({ representation_profile_id: "setup-uhd" }).where("identity_id", "=", recent).execute();
    await db.insertInto("compat_tags").values({ id: 7, label: "kids", created_at: nowIso() }).execute();
    await db.insertInto("resource_tags").values({ resource_ref: `movie:${tagged}`, tag_id: 7, created_at: nowIso() }).execute();

    const all = await readBulkAssignCandidates(db, "q-hd", { domain: "movie", currentSetup: "any" });
    expect(all.setups.map((row) => row.id)).toEqual(["setup-hd"]);
    expect(all.allSetups.map((row) => row.id)).toEqual(["setup-hd", "setup-uhd"]);
    expect(all.total).toBe(3);
    expect(all.truncated).toBe(false);

    expect((await readBulkAssignCandidates(db, "q-hd", { domain: "movie", currentSetup: "setup-uhd" })).titles.map((row) => row.id)).toEqual([recent]);
    expect((await readBulkAssignCandidates(db, "q-hd", { domain: "movie", currentSetup: "none" })).total).toBe(2);
    expect((await readBulkAssignCandidates(db, "q-hd", { domain: "movie", currentSetup: "any", tagId: 7 })).titles.map((row) => row.id)).toEqual([tagged]);
    expect(
      (await readBulkAssignCandidates(db, "q-hd", { domain: "movie", currentSetup: "any", yearFrom: 2000, yearTo: 2020 })).titles.map((row) => row.id)
    ).toEqual([recent]);
    expect(old).toBeTruthy();
  });
});
