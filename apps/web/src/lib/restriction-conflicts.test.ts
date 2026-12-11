import { describe, expect, it } from "vitest";
import type { ReleaseRestrictionDto, ReleaseRestrictionSpec } from "@mediarr/contracts";
import { findRestrictionConflicts } from "./restriction-conflicts.js";

let n = 0;
const rule = (spec: Partial<ReleaseRestrictionSpec>, enabled = true): ReleaseRestrictionDto => {
  const full: ReleaseRestrictionSpec = {
    name: `rule ${++n}`,
    enabled,
    mode: "reject",
    scope: { type: "global", id: null },
    alternatives: [{ type: "phrase", value: "x" }],
    preferenceScore: 0,
    ...spec,
  };
  return { id: `id${n}`, name: full.name, enabled, version: 1, spec: full, scope: full.scope, createdAt: "", updatedAt: "" };
};

describe("ST038 contradictory release restrictions", () => {
  it("flags a phrase that is required and rejected in the same scope", () => {
    const conflicts = findRestrictionConflicts([
      rule({ name: "Need x265", mode: "require", alternatives: [{ type: "phrase", value: "x265" }] }),
      rule({ name: "No HEVC", mode: "reject", alternatives: [{ type: "phrase", value: "X265 " }, { type: "phrase", value: "hevc" }] }),
    ]);
    expect(conflicts).toEqual([
      { kind: "requireAndReject", phrase: "x265", requireRule: "Need x265", rejectRule: "No HEVC", scopeKey: "global" },
    ]);
  });

  it("does not flag different scopes, disabled rules or a still-satisfiable require", () => {
    expect(
      findRestrictionConflicts([
        rule({ mode: "require", alternatives: [{ type: "phrase", value: "x265" }] }),
        rule({ mode: "reject", scope: { type: "domain", id: "movie" }, alternatives: [{ type: "phrase", value: "x265" }] }),
        rule({ mode: "reject", alternatives: [{ type: "phrase", value: "x265" }] }, false),
      ])
    ).toEqual([]);
    expect(
      findRestrictionConflicts([
        rule({ mode: "require", alternatives: [{ type: "phrase", value: "x265" }, { type: "phrase", value: "av1" }] }),
        rule({ mode: "reject", alternatives: [{ type: "phrase", value: "x265" }] }),
      ])
    ).toEqual([]);
  });

  it("flags a reject pattern that matches every release", () => {
    expect(
      findRestrictionConflicts([rule({ name: "Oops", alternatives: [{ type: "regex", value: ".*", flags: "" }] })])
    ).toEqual([{ kind: "rejectsEverything", rule: "Oops", pattern: ".*", scopeKey: "global" }]);
    expect(
      findRestrictionConflicts([rule({ alternatives: [{ type: "regex", value: "\\bcam\\b", flags: "i" }] })])
    ).toEqual([]);
  });
});
