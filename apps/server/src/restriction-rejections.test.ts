import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { projectRuleRejections, readRuleRejections, ruleRejectionReason } from "./services/restrictionRejections.js";

const ruleId = "0b6a3a4e-5f0d-4d5e-9a51-6a2b8c1f7e11";
const otherRule = "9d1c2b3a-0000-4000-8000-000000000001";
const evidence = (id: string, mode: string, status: string) => ({ ruleId: id, ruleName: "r", mode, status });

describe("ST036 recently rejected releases per restriction rule", () => {
  it("names why a rule turned a candidate away", () => {
    expect(ruleRejectionReason(evidence(ruleId, "reject", "matched"), ruleId)).toBe("rejected_text_matched");
    expect(ruleRejectionReason(evidence(ruleId, "require", "missing"), ruleId)).toBe("required_text_missing");
    expect(ruleRejectionReason(evidence(ruleId, "reject", "invalid"), ruleId)).toBe("rule_invalid");
    expect(ruleRejectionReason(evidence(ruleId, "reject", "missing"), ruleId)).toBeNull();
    expect(ruleRejectionReason(evidence(ruleId, "prefer", "matched"), ruleId)).toBeNull();
    expect(ruleRejectionReason(evidence(otherRule, "reject", "matched"), ruleId)).toBeNull();
  });

  it("projects only rejected candidates of this rule and skips unreadable rows", () => {
    const rows = [
      { resource_ref: "movie:1", decided_at: "2026-11-09T00:00:00.000Z", candidates: "not json" },
      {
        resource_ref: "movie:2",
        decided_at: "2026-11-08T00:00:00.000Z",
        candidates: JSON.stringify([
          { title: "Bad.Group.1080p", accepted: false, indexers: ["Alpha"], restrictionEvidence: [evidence(ruleId, "reject", "matched")] },
          { title: "Accepted.1080p", accepted: true, indexers: ["Alpha"], restrictionEvidence: [evidence(ruleId, "reject", "matched")] },
          { title: "Other.Rule", accepted: false, indexers: ["Beta"], restrictionEvidence: [evidence(otherRule, "reject", "matched")] },
        ]),
      },
    ];
    expect(projectRuleRejections(rows, ruleId)).toEqual([
      { title: "Bad.Group.1080p", indexers: ["Alpha"], decidedAt: "2026-11-08T00:00:00.000Z", resourceRef: "movie:2", reason: "rejected_text_matched" },
    ]);
  });

  describe("database read", () => {
    let context: TestDbContext;
    beforeAll(async () => {
      context = await createSqliteTestDb();
      const insert = (resourceRef: string, decidedAt: string, title: string) =>
        context.handle.db
          .insertInto("decision_snapshots")
          .values({
            id: randomUUID(),
            resource_ref: resourceRef,
            search_attempt_id: null,
            profile_id: null,
            config_fingerprint: "fixture",
            candidates: JSON.stringify([
              { title, accepted: false, indexers: ["Alpha"], restrictionEvidence: [evidence(ruleId, "reject", "matched")] },
            ]),
            winner_title: null,
            decided_at: decidedAt,
            correlation_id: randomUUID(),
            policy: null,
            policy_version: null,
            ranking: null,
            inputs: null,
          })
          .execute();
      await insert("movie:recent", "2026-11-05T00:00:00.000Z", "Recent.Release");
      await insert("movie:old", "2026-09-01T00:00:00.000Z", "Old.Release");
      await insert("adult-scene:1", "2026-11-06T00:00:00.000Z", "Private.Release");
    });
    afterAll(async () => {
      await context.cleanup();
    });

    it("reads the last 30 days and withholds the private domain outside its scope", async () => {
      const now = new Date("2026-11-10T00:00:00.000Z");
      const hidden = await readRuleRejections(context.handle.db, ruleId, { hidePrivate: true, now });
      expect(hidden.rejections.map((item) => item.title)).toEqual(["Recent.Release"]);
      expect(hidden).toMatchObject({ windowDays: 30, truncated: false, scannedSnapshots: 1 });
      const scoped = await readRuleRejections(context.handle.db, ruleId, { hidePrivate: false, now });
      expect(scoped.rejections.map((item) => item.title)).toEqual(["Private.Release", "Recent.Release"]);
      const none = await readRuleRejections(context.handle.db, otherRule, { hidePrivate: false, now });
      expect(none.rejections).toEqual([]);
    });
  });
});
