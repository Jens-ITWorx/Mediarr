import { describe, expect, it } from "vitest";
import { failingReleaseGroups, releaseGroupFromTitle } from "./release-group-reputation.js";

describe("release groups with a bad record (FE061)", () => {
  it("reads only a clear scene-style group tail", () => {
    expect(releaseGroupFromTitle("Show.S01E02.1080p.WEB-DL-NTb")).toBe("NTb");
    expect(releaseGroupFromTitle("Movie.2024.2160p.x265-GRP.mkv")).toBe("GRP");
    expect(releaseGroupFromTitle("Movie 2024 1080p WEB-DL")).toBeNull();
    expect(releaseGroupFromTitle("Movie.2024.1080p.WEB-DL")).toBeNull();
    expect(releaseGroupFromTitle("Plain title")).toBeNull();
  });
  it("counts failed downloads per group, ignores operator blocks and lone failures", () => {
    const rows = failingReleaseGroups([
      { source: "failed_grab", releaseTitle: "A.1080p-BAD" },
      { source: "failed_grab", releaseTitle: "B.720p-bad" },
      { source: "failed_grab", releaseTitle: "C.720p-BAD" },
      { source: "manual", releaseTitle: "D.720p-OTHER" },
      { source: "manual", releaseTitle: "E.720p-OTHER" },
      { source: "failed_grab", releaseTitle: "F.720p-ONCE" },
    ]);
    expect(rows).toEqual([{ group: "BAD", failures: 3 }]);
  });
});
