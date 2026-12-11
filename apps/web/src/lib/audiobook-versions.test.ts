import { describe, expect, it } from "vitest";
import { readAudiobookVersions, versionAbridged, versionDuration, versionNarrators } from "./audiobook-versions.js";

describe("OM051 audiobook versions", () => {
  it("reads only well-formed versions", () => {
    expect(readAudiobookVersions(undefined)).toEqual([]);
    expect(readAudiobookVersions([{ identityId: "a", narrators: [] }, { narrators: [] }, null])).toHaveLength(1);
  });
  it("formats length, abridgement and narrators, saying unknown honestly", () => {
    expect(versionDuration(42120)).toBe("11 h 42 min");
    expect(versionDuration(null)).toBe("Unknown");
    expect(versionAbridged(true)).toBe("Abridged");
    expect(versionAbridged(false)).toBe("Unabridged");
    expect(versionAbridged(null)).toBe("Unknown");
    expect(versionNarrators(["A", "B"])).toBe("A, B");
    expect(versionNarrators([])).toBe("Narrator unknown");
  });
});
