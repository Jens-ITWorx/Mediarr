import { expect, it } from "vitest";
import { readOnboardingRootSuggestions } from "./onboarding-root-suggestions.js";
const row = { id: "child", rootId: "registered", path: "/media/Films", relativePath: "Films", suggestedDomain: "movie", fileCount: 3, countComplete: true, evidence: "folder-name", filesystem: { status: "unsupported-platform", type: null, pooled: null }, writable: true };
const fixture = { suggestions: [row], incomplete: false, reasons: [], limits: { roots: 24, suggestions: 32, entries: 5000, directories: 512, depth: 4 } };
it("keeps exact, lower-bound and unavailable file counts distinct from platform mount evidence", () => {
  expect(readOnboardingRootSuggestions(fixture)?.suggestions[0]?.fileCount).toBe(3);
  expect(readOnboardingRootSuggestions({ ...fixture, incomplete: true, suggestions: [{ ...row, countComplete: false }] })?.suggestions[0]?.countComplete).toBe(false);
  expect(readOnboardingRootSuggestions({ ...fixture, suggestions: [{ ...row, countComplete: false, fileCount: null, evidence: "unavailable" }] })?.suggestions[0]?.fileCount).toBeNull();
  expect(readOnboardingRootSuggestions({ ...fixture, suggestions: [{ ...row, fileCount: null }] })).toBeNull();
  expect(readOnboardingRootSuggestions({ ...fixture, suggestions: [row, row] })).toBeNull();
  expect(readOnboardingRootSuggestions({ ...fixture, suggestions: [{ ...row, suggestedDomain: "invented" }] })).toBeNull();
});
