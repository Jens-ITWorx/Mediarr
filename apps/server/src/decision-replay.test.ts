import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import type { ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionTarget } from "@mediarr/release-engine";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";
import { decisionReplayability, replayDecision } from "./services/decisionReplay.js";

const group = (key: string, title: string): ReleaseGroup => ({
  key,
  title,
  sizeBytes: 8 * 1024 ** 3,
  infohash: null,
  bestSeeders: 10,
  sources: [
    {
      indexerId: "indexer-1",
      indexerName: "Indexer",
      title,
      sizeBytes: 8 * 1024 ** 3,
      publishDate: null,
      seeders: 10,
      leechers: 1,
      categories: [2000],
      flags: [],
      protocol: "torrent",
      downloadUrl: null,
      magnetUrl: `magnet:?xt=urn:btih:${key.padEnd(40, "0").slice(0, 40)}`,
      infohash: null,
      guid: key,
    },
  ],
});
const target: DecisionTarget = {
  resourceRef: "movie:replay-1",
  domain: "movie",
  title: "Dune",
  year: 2021,
};
const groups = [group("uhd", "Dune.2021.2160p.WEB-DL"), group("hd", "Dune.2021.1080p.WEB-DL")];

describe.each(await testDialects())("historical decision replay [$name]", ({ create }) => {
  let ctx: TestDbContext, db: Db, profileId: string;
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    await ensureDefaultPolicies(db);
    profileId = (await loadDefaultPolicy(db)).profileId;
  });
  afterEach(async () => ctx?.cleanup());

  const decide = async (options: { selectedGroupKey?: string } = {}) =>
    (
      await new DecisionEngine(db).decide(
        groups,
        target,
        await loadPolicyById(db, profileId),
        options
      )
    ).snapshotId;
  const inventory = async () => ({
    snapshots: await db.selectFrom("decision_snapshots").selectAll().orderBy("id").execute(),
    profiles: await db.selectFrom("quality_profiles").selectAll().orderBy("id").execute(),
  });

  it("reproduces the stored winner and reports no change under the same profile", async () => {
    const id = await decide();
    const before = await inventory();
    const replay = await replayDecision(db, id);
    expect(replay).toMatchObject({
      status: "replayed",
      original: { winnerGroupKey: "uhd", reproducible: true },
      proposed: { profileId, winnerGroupKey: "uhd" },
      winnerChanged: false,
      acceptanceChanges: [],
    });
    if (replay.status === "replayed")
      expect(replay.proposed.policyVersion).toBe(replay.original.policyVersion);
    expect(await inventory()).toEqual(before);
  });

  it("shows how a changed profile would have decided, without changing anything", async () => {
    const id = await decide();
    await db
      .updateTable("quality_profiles")
      .set({ items: JSON.stringify(["WEBDL-1080p"]), cutoff: "WEBDL-1080p" })
      .where("id", "=", profileId)
      .execute();
    const before = await inventory();
    const replay = await replayDecision(db, id);
    expect(replay).toMatchObject({
      status: "replayed",
      original: { winnerGroupKey: "uhd", reproducible: true },
      proposed: { winnerGroupKey: "hd", ranking: { acceptedCount: 1, secondChoice: null } },
      winnerChanged: true,
      acceptanceChanges: [{ groupKey: "uhd", before: true, after: false }],
    });
    if (replay.status === "replayed")
      expect(replay.proposed.policyVersion).not.toBe(replay.original.policyVersion);
    expect(await inventory()).toEqual(before);
  });

  it("replays a manual pick as that same pick, and reports when it would be refused", async () => {
    const id = await decide({ selectedGroupKey: "hd" });
    expect(await replayDecision(db, id)).toMatchObject({
      status: "replayed",
      selection: "manual",
      original: { winnerGroupKey: "hd", reproducible: true },
      proposed: { winnerGroupKey: "hd", ranking: { selection: "manual" } },
      winnerChanged: false,
    });
    await db
      .updateTable("quality_profiles")
      .set({ items: JSON.stringify(["WEBDL-2160p"]), cutoff: "WEBDL-2160p" })
      .where("id", "=", profileId)
      .execute();
    expect(await replayDecision(db, id)).toMatchObject({
      selection: "manual",
      proposed: { winnerGroupKey: null },
      winnerChanged: true,
    });
  });

  it("classifies replayability in SQL without hydrating large columns", async () => {
    const ids = [await decide(), await decide(), await decide(), await decide()];
    await db
      .updateTable("decision_snapshots")
      .set({ policy: null })
      .where("id", "=", ids[1]!)
      .execute();
    await db
      .updateTable("decision_snapshots")
      .set({ inputs: null })
      .where("id", "=", ids[2]!)
      .execute();
    const row = await db
      .selectFrom("decision_snapshots")
      .select("inputs")
      .where("id", "=", ids[3]!)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("decision_snapshots")
      .set({ inputs: row.inputs!.replace('"matcher":false', '"matcher":true') })
      .where("id", "=", ids[3]!)
      .execute();
    const rows = await db
      .selectFrom("decision_snapshots")
      .select(["id", decisionReplayability().as("replay")])
      .execute();
    const byId = new Map(rows.map((r) => [r.id, r.replay]));
    expect(ids.map((id) => byId.get(id))).toEqual([
      "available",
      "legacy_snapshot",
      "input_not_retained",
      "domain_matcher",
    ]);
  });

  it("reports legacy, unretained and matcher-dependent snapshots as unavailable", async () => {
    const id = await decide();
    await db.updateTable("decision_snapshots").set({ policy: null }).where("id", "=", id).execute();
    expect(await replayDecision(db, id)).toEqual({
      status: "unavailable",
      snapshotId: id,
      reason: "legacy_snapshot",
    });
    const second = await decide();
    await db
      .updateTable("decision_snapshots")
      .set({ inputs: null })
      .where("id", "=", second)
      .execute();
    expect((await replayDecision(db, second)).status).toBe("unavailable");
    const third = await decide();
    const row = await db
      .selectFrom("decision_snapshots")
      .select("inputs")
      .where("id", "=", third)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("decision_snapshots")
      .set({ inputs: row.inputs!.replace('"matcher":false', '"matcher":true') })
      .where("id", "=", third)
      .execute();
    expect(await replayDecision(db, third)).toMatchObject({ reason: "domain_matcher" });
  });

  it("answers unknown snapshots and profiles with 404", async () => {
    await expect(replayDecision(db, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
    await expect(replayDecision(db, await decide(), randomUUID())).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});
