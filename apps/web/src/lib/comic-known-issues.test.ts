import { describe, expect, it } from "vitest";
import { KNOWN_ISSUES_BATCH, knownIssuesNotice, knownIssuesToAdd, type KnownIssuesResponse } from "./comic-known-issues.js";

const base: KnownIssuesResponse = { status: "ok", missing: [], knownTotal: 0, inLibrary: 0, unnumbered: 0 };
const issue = (n: number) => ({ externalId: `4000-${n}`, issueIdentifier: String(n), title: null });

describe("OM067 known issues checklist", () => {
  it("explains every non-list state honestly", () => {
    expect(knownIssuesNotice(undefined)).toBeNull();
    expect(knownIssuesNotice({ ...base, status: "no-volume" })).toBe("comicKnownIssues.noVolume");
    expect(knownIssuesNotice({ ...base, status: "unconfigured" })).toBe("comicKnownIssues.unconfigured");
    expect(knownIssuesNotice({ ...base, status: "unavailable" })).toBe("comicKnownIssues.unavailable");
    expect(knownIssuesNotice(base)).toBe("comicKnownIssues.allPresent");
    expect(knownIssuesNotice({ ...base, missing: [issue(1)] })).toBeNull();
  });

  it("adds only checked issues, in list order, bounded per click", () => {
    const missing = Array.from({ length: 80 }, (_, i) => issue(i + 1));
    expect(knownIssuesToAdd(missing, new Set(["4000-3", "4000-1", "nope"])).map((i) => i.issueIdentifier)).toEqual(["1", "3"]);
    expect(knownIssuesToAdd(missing, new Set(missing.map((i) => i.externalId)))).toHaveLength(KNOWN_ISSUES_BATCH);
  });
});
