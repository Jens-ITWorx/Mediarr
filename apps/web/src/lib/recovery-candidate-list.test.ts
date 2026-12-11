import { describe, expect, it } from "vitest";
import { candidateBindBlockedReason, filterRecoveryCandidates } from "./recovery-candidate-list.js";

const rows = [
  { id: "a", status: "available", title: "Alien", relativePath: "Movies/Alien (1979)/alien.mkv" },
  { id: "b", status: "registered", title: "Aliens", relativePath: "Movies/Aliens (1986)/aliens.mkv" },
  { id: "c", status: "review", title: null, relativePath: "Series/Dark/S01E01.mkv" },
];

describe("candidateBindBlockedReason (OP111)", () => {
  it("allows only available and explains every other status", () => {
    expect(candidateBindBlockedReason("available")).toBeNull();
    expect(candidateBindBlockedReason("registered")).toBe("recoveryCandidates.blockedRegistered");
    expect(candidateBindBlockedReason("review")).toBe("recoveryCandidates.blockedReview");
    expect(candidateBindBlockedReason("weird")).toBe("recoveryCandidates.blockedUnknown");
  });
});

describe("filterRecoveryCandidates (OP112)", () => {
  it("matches all terms against title and path", () => {
    expect(filterRecoveryCandidates(rows, "alien 1986", "all").map((r) => r.id)).toEqual(["b"]);
    expect(filterRecoveryCandidates(rows, "s01e01", "all").map((r) => r.id)).toEqual(["c"]);
    expect(filterRecoveryCandidates(rows, "  ", "all")).toHaveLength(3);
  });
  it("filters by status", () => {
    expect(filterRecoveryCandidates(rows, "alien", "available").map((r) => r.id)).toEqual(["a"]);
    expect(filterRecoveryCandidates(rows, "", "review").map((r) => r.id)).toEqual(["c"]);
  });
});
