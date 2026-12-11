import { describe, expect, it } from "vitest";
import { publishDateIn } from "./services/grabReleaseSource.js";

const candidates = JSON.stringify([
  {
    title: "Dune.2021.2160p",
    provenance: [
      { indexerId: "idx-a", publishDate: "2026-11-01T10:00:00.000Z" },
      { indexerId: "idx-b", publishDate: "2026-11-03T10:00:00.000Z" },
    ],
  },
  { title: "Other.Release", provenance: [{ indexerId: "idx-a", publishDate: "2026-10-01T10:00:00.000Z" }] },
]);

describe("OP045 release publish date from the decision snapshot", () => {
  it("takes the date from the grab's own indexer", () => {
    expect(publishDateIn(candidates, "Dune.2021.2160p", "idx-b")).toBe("2026-11-03T10:00:00.000Z");
  });

  it("never picks one of several sources when the grab's indexer is unknown", () => {
    expect(publishDateIn(candidates, "Dune.2021.2160p", null)).toBeNull();
    expect(publishDateIn(candidates, "Other.Release", null)).toBe("2026-10-01T10:00:00.000Z");
  });

  it("stays unknown for a missing title, a missing date or unreadable JSON", () => {
    expect(publishDateIn(candidates, "Missing", "idx-a")).toBeNull();
    expect(publishDateIn(JSON.stringify([{ title: "X", provenance: [{ indexerId: "a", publishDate: null }] }]), "X", "a")).toBeNull();
    expect(publishDateIn("{not json", "X", "a")).toBeNull();
  });
});
