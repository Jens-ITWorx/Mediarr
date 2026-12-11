import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { INHERIT, PolicyRepository, resolveEffectivePolicy, evaluateConditions, type ResolvedAssignment } from "./policy.js";

const A = (over: Partial<ResolvedAssignment>): ResolvedAssignment => ({ id: over.id ?? Math.random().toString(36), scopeType: "global", scopeId: null, fields: {}, conditions: null, priority: 0, version: 1, enabled: true, ...over });

describe("resolveEffectivePolicy — inheritance, override, reset, provenance", () => {
  it("more-specific scopes override less-specific, with provenance", () => {
    const eff = resolveEffectivePolicy([
      A({ id: "g", scopeType: "global", fields: { quality: "A", monitored: true } }),
      A({ id: "d", scopeType: "domain", scopeId: "movie", fields: { quality: "B" } }),
      A({ id: "e", scopeType: "entity", scopeId: "m1", fields: { retention: 30 } }),
    ]);
    expect(eff.fields).toEqual({ quality: "B", monitored: true, retention: 30 });
    expect(eff.provenance.quality!.scopeType).toBe("domain"); // domain won over global
    expect(eff.provenance.monitored!.scopeType).toBe("global"); // inherited unchanged
    expect(eff.provenance.retention!.scopeType).toBe("entity");
  });

  it("an explicit reset-to-inherited sentinel restores the inherited value", () => {
    const eff = resolveEffectivePolicy([
      A({ id: "g", scopeType: "global", fields: { quality: "A" } }),
      A({ id: "e", scopeType: "entity", scopeId: "m1", fields: { quality: INHERIT } }),
    ]);
    expect(eff.fields.quality).toBe("A"); // entity reset → inherits global A
    expect(eff.provenance.quality!.scopeType).toBe("global");
  });

  it("detects same-level conflicts (two tags) and breaks them by priority deterministically", () => {
    const eff = resolveEffectivePolicy([
      A({ id: "t1", scopeType: "tag", scopeId: "hdr", fields: { quality: "2160p" }, priority: 10 }),
      A({ id: "t2", scopeType: "tag", scopeId: "small", fields: { quality: "1080p" }, priority: 5 }),
    ]);
    expect(eff.fields.quality).toBe("2160p"); // higher-priority tag wins
    expect(eff.conflicts).toHaveLength(1);
    expect(eff.conflicts[0]!.field).toBe("quality");
    expect(eff.conflicts[0]!.candidates).toHaveLength(2);
  });

  it("agreeing same-level tags are NOT a conflict", () => {
    const eff = resolveEffectivePolicy([
      A({ id: "t1", scopeType: "tag", scopeId: "a", fields: { quality: "1080p" } }),
      A({ id: "t2", scopeType: "tag", scopeId: "b", fields: { quality: "1080p" } }),
    ]);
    expect(eff.conflicts).toHaveLength(0);
  });

  it("conditional assignments only apply when their conditions pass", () => {
    const assignments = [A({ id: "g", fields: { quality: "A" } }), A({ id: "d", scopeType: "domain", scopeId: "movie", fields: { quality: "UHD" }, conditions: [{ path: "year", op: "gte", value: 2000 }] })];
    expect(resolveEffectivePolicy(assignments, { year: 1999 }).fields.quality).toBe("A"); // condition fails → inherit
    expect(resolveEffectivePolicy(assignments, { year: 2001 }).fields.quality).toBe("UHD");
  });

  it("policyVersion is deterministic and changes when a contributing version bumps", () => {
    const v1 = resolveEffectivePolicy([A({ id: "g", version: 1, fields: { q: "A" } })]).policyVersion;
    const v1again = resolveEffectivePolicy([A({ id: "g", version: 1, fields: { q: "A" } })]).policyVersion;
    const v2 = resolveEffectivePolicy([A({ id: "g", version: 2, fields: { q: "A" } })]).policyVersion;
    expect(v1).toBe(v1again);
    expect(v2).not.toBe(v1);
  });
});

describe("evaluateConditions", () => {
  it("supports the operator set", () => {
    expect(evaluateConditions([{ path: "genres", op: "contains", value: "anime" }], { genres: ["anime", "action"] })).toBe(true);
    expect(evaluateConditions([{ path: "type", op: "in", value: ["movie", "series"] }], { type: "movie" })).toBe(true);
    expect(evaluateConditions([{ path: "year", op: "lt", value: 1980 }], { year: 1999 })).toBe(false);
    expect(evaluateConditions([{ path: "x", op: "exists" }], {})).toBe(false);
  });
});

for (const dialect of await testDialects()) {
  describe(`PolicyRepository [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: PolicyRepository;
    beforeEach(async () => {
      ctx = await dialect.create();
      repo = new PolicyRepository(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("sets/merges fields, bumps version, audits, and resolves a stored chain", async () => {
      await repo.setFields({ scopeType: "global", scopeId: null }, { quality: "A", monitored: true });
      await repo.setFields({ scopeType: "domain", scopeId: "movie" }, { quality: "B" });
      const id = await repo.setFields({ scopeType: "entity", scopeId: "m1" }, { retention: 30 });
      await repo.setFields({ scopeType: "entity", scopeId: "m1" }, { upgrade: false }); // merge → version 2

      const eff = await repo.resolveForChain([
        { scopeType: "global", scopeId: null },
        { scopeType: "domain", scopeId: "movie" },
        { scopeType: "entity", scopeId: "m1" },
      ]);
      expect(eff.fields).toEqual({ quality: "B", monitored: true, retention: 30, upgrade: false });
      const revs = await repo.revisions(id);
      expect(revs.map((r) => r.version)).toEqual([2, 1]); // append-only provenance history
    });

    it("R8: concurrent first-time creates on one scope yield a SINGLE assignment (uniqueness)", async () => {
      const node = { scopeType: "entity" as const, scopeId: "m1" };
      // two writers create the same scope for the first time, concurrently
      await Promise.all([
        repo.setFields(node, { quality: "A" }),
        repo.setFields(node, { retention: 30 }),
      ]);
      const rows = await ctx.handle.db.selectFrom("policy_assignments").selectAll().where("scope_type", "=", "entity").where("scope_id", "=", "m1").execute();
      expect(rows).toHaveLength(1); // no duplicate scope row
      // and neither writer's field was lost — the loser retried as a merge
      const eff = await repo.resolveForChain([node]);
      expect(eff.fields).toEqual({ quality: "A", retention: 30 });
    });

    it("R8: concurrent merges on the same scope never lose an update (version CAS)", async () => {
      const node = { scopeType: "global" as const, scopeId: null };
      await repo.setFields(node, { base: true }); // version 1
      // two concurrent merges of DIFFERENT fields
      await Promise.all([
        repo.setFields(node, { a: 1 }),
        repo.setFields(node, { b: 2 }),
      ]);
      const eff = await repo.resolveForChain([node]);
      expect(eff.fields).toEqual({ base: true, a: 1, b: 2 }); // both survived
      const row = await ctx.handle.db.selectFrom("policy_assignments").selectAll().where("scope_type", "=", "global").executeTakeFirstOrThrow();
      expect(row.version).toBe(3); // v1 base, then two successful CAS bumps
    });

    it("resets a field to inherited (removes the override)", async () => {
      await repo.setFields({ scopeType: "global", scopeId: null }, { quality: "A" });
      await repo.setFields({ scopeType: "entity", scopeId: "m1" }, { quality: "B" });
      await repo.resetField({ scopeType: "entity", scopeId: "m1" }, "quality");
      const eff = await repo.resolveForChain([{ scopeType: "global", scopeId: null }, { scopeType: "entity", scopeId: "m1" }]);
      expect(eff.fields.quality).toBe("A"); // reverted to inherited global
    });

    it("simulate projects a change WITHOUT persisting", async () => {
      await repo.setFields({ scopeType: "global", scopeId: null }, { quality: "A" });
      const nodes = [{ scopeType: "global" as const, scopeId: null }, { scopeType: "entity" as const, scopeId: "m1" }];
      const sim = await repo.simulate(nodes, [{ node: { scopeType: "entity", scopeId: "m1" }, fields: { quality: "UHD" } }]);
      expect(sim.fields.quality).toBe("UHD");
      // stored state is unchanged
      expect((await repo.resolveForChain(nodes)).fields.quality).toBe("A");
    });

    it("re-verify (adversarial): the effective policyVersion bumps on an effective change, and a captured historical version is NEVER retroactively rewritten", async () => {
      const chain = [{ scopeType: "global" as const, scopeId: null }, { scopeType: "entity" as const, scopeId: "m1" }];
      const id = await repo.setFields({ scopeType: "entity", scopeId: "m1" }, { quality: "1080p", upgrade: true }); // v1
      const eff1 = await repo.resolveForChain(chain);
      const capturedVersion = eff1.policyVersion; // a downstream decision would persist THIS string
      const capturedFields = { ...eff1.fields };
      expect(capturedFields).toMatchObject({ quality: "1080p", upgrade: true });

      // an effective change: same scope, different value → CAS bump to v2
      await repo.setFields({ scopeType: "entity", scopeId: "m1" }, { quality: "2160p" });
      const eff2 = await repo.resolveForChain(chain);
      expect(eff2.fields.quality).toBe("2160p");
      // (1) version bump on effective change — the composite policyVersion is different
      expect(eff2.policyVersion).not.toBe(capturedVersion);

      // (2) historical version preserved — the append-only revision for v1 still holds the EXACT
      //     original field-set; the later bump did not overwrite history in place.
      const revs = await repo.revisions(id);
      expect(revs.map((r) => r.version)).toEqual([2, 1]); // append-only, newest first
      const v1 = revs.find((r) => r.version === 1)!;
      expect(JSON.parse(v1.fields as string)).toEqual({ quality: "1080p", upgrade: true }); // untouched
      // (3) re-resolving the ORIGINAL captured assignment set reproduces the original version+fields
      const replay = resolveEffectivePolicy([
        { id, scopeType: "entity", scopeId: "m1", fields: JSON.parse(v1.fields as string), conditions: null, priority: 0, version: 1, enabled: true },
      ]);
      expect(replay.policyVersion).toBe(capturedVersion); // deterministic: same inputs → same version
      expect(replay.fields).toEqual(capturedFields);
    });

    it("templates + bulk assignment", async () => {
      const tpl = await repo.createTemplate({ name: "Archive UHD", domain: "movie", fields: { quality: "2160p", upgrade: true } });
      await repo.applyTemplate({ scopeType: "entity", scopeId: "m1" }, tpl);
      expect((await repo.resolveForChain([{ scopeType: "entity", scopeId: "m1" }])).fields).toMatchObject({ quality: "2160p", upgrade: true });

      await repo.bulkAssign([{ scopeType: "entity", scopeId: "m2" }, { scopeType: "entity", scopeId: "m3" }], { monitored: false });
      expect((await repo.resolveForChain([{ scopeType: "entity", scopeId: "m2" }])).fields.monitored).toBe(false);
      expect((await repo.resolveForChain([{ scopeType: "entity", scopeId: "m3" }])).fields.monitored).toBe(false);
    });
  });
}
