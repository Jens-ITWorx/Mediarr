import { expect, it } from "vitest";
import { readColdArchiveAdvice } from "./cold-archive.js";
import { coldAdvice } from "./cold-archive.fixture.js";
it("accepts only the exact domain, published cold roots and existing reviewed move handoff", () => {
  expect(readColdArchiveAdvice(coldAdvice, "movie")).toEqual(coldAdvice);
  expect(readColdArchiveAdvice(coldAdvice, "series")).toBeNull();
  expect(readColdArchiveAdvice({ ...coldAdvice, evidence: { ...coldAdvice.evidence, movementRequiresFreshReview: false } }, "movie")).toBeNull();
  expect(readColdArchiveAdvice({ ...coldAdvice, proposals: [{ ...coldAdvice.proposals[0], targetRootFolderIds: ["unproven-root"] }] }, "movie")).toBeNull();
  expect(readColdArchiveAdvice({ ...coldAdvice, proposals: [{ ...coldAdvice.proposals[0], handoff: { ...coldAdvice.proposals[0]!.handoff, apply: "https://untrusted.example/automatic-move" } }] }, "movie")).toBeNull();
});
