import { describe, expect, it } from "vitest";
import { matrixCell, toggleMatrixCell, type MatrixRule } from "./notification-matrix.js";

const ALL = ["IMPORT_COMPLETED", "IMPORT_FAILED", "HEALTH"];
const rule = (patch: Partial<MatrixRule>): MatrixRule => ({
  id: "r1",
  targetId: "t1",
  enabled: true,
  priority: 100,
  eventClasses: [],
  ...patch,
});

describe("ST085 notification matrix", () => {
  it("reads an empty class list as every class and ignores disabled rules", () => {
    expect(matrixCell([rule({})], "t1", "HEALTH")).toBe("routed");
    expect(matrixCell([rule({ eventClasses: ["IMPORT_FAILED"] })], "t1", "HEALTH")).toBe("off");
    expect(matrixCell([rule({ enabled: false })], "t1", "HEALTH")).toBe("noRule");
    expect(matrixCell([], "t1", "HEALTH")).toBe("noRule");
  });

  it("unchecking an all-classes rule lists the remaining classes explicitly", () => {
    expect(toggleMatrixCell([rule({})], "t1", "HEALTH", ALL)).toEqual([
      { ruleId: "r1", eventClasses: ["IMPORT_COMPLETED", "IMPORT_FAILED"] },
    ]);
  });

  it("never writes an empty list: the last class switches the rule off", () => {
    expect(toggleMatrixCell([rule({ eventClasses: ["HEALTH"] })], "t1", "HEALTH", ALL)).toEqual([
      { ruleId: "r1", enabled: false },
    ]);
  });

  it("checking adds the class to the first rule, collapsing to all when complete", () => {
    const rules = [
      rule({ id: "b", priority: 200, eventClasses: ["IMPORT_FAILED"] }),
      rule({ id: "a", priority: 10, eventClasses: ["IMPORT_COMPLETED", "IMPORT_FAILED"] }),
    ];
    expect(toggleMatrixCell(rules, "t1", "HEALTH", ALL)).toEqual([{ ruleId: "a", eventClasses: [] }]);
    expect(toggleMatrixCell([rule({ eventClasses: ["HEALTH"] })], "t1", "IMPORT_FAILED", ALL)).toEqual([
      { ruleId: "r1", eventClasses: ["HEALTH", "IMPORT_FAILED"] },
    ]);
  });

  it("removes the class from every rule that carries it, and needs a rule to add one", () => {
    const rules = [rule({ id: "a" }), rule({ id: "b", eventClasses: ["HEALTH", "IMPORT_FAILED"] })];
    expect(toggleMatrixCell(rules, "t1", "HEALTH", ALL)).toEqual([
      { ruleId: "a", eventClasses: ["IMPORT_COMPLETED", "IMPORT_FAILED"] },
      { ruleId: "b", eventClasses: ["IMPORT_FAILED"] },
    ]);
    expect(toggleMatrixCell([], "t1", "HEALTH", ALL)).toBeNull();
  });
});
