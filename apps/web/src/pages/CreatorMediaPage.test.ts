import { describe, expect, it } from "vitest";
import { readCreatorFilter } from "./CreatorMediaPage.js";

describe("creator filter form contract", () => {
  it("preserves zero minimum duration and explicit exclusions without sending empty restrictions", () => {
    const data = new FormData();
    data.set("titleIncludes", " homelab, tutorials, ");
    data.set("titleExcludes", "");
    data.set("minDurationSeconds", "0");
    data.set("maxDurationSeconds", "3600");
    data.append("typeExcludes", "short");
    data.append("typeExcludes", "livestream");
    data.set("filterSinceDate", "2026-01-01");
    expect(readCreatorFilter(data)).toEqual({ titleIncludes: ["homelab", "tutorials"], minDurationSeconds: 0, maxDurationSeconds: 3600, typeExcludes: ["short", "livestream"], sinceDate: "2026-01-01" });
    expect(readCreatorFilter(new FormData())).toEqual({});
    const formats = new FormData();
    formats.set("tagsInclude", "Homelab, unraid");
    formats.set("minHeight", "2160");
    formats.set("requireHdr", "on");
    formats.append("videoCodecs", "av01");
    formats.set("filterLanguage", " EN ");
    expect(readCreatorFilter(formats)).toEqual({
      tagsInclude: ["Homelab", "unraid"],
      minHeight: 2160,
      requireHdr: true,
      videoCodecs: ["av01"],
      language: "en",
    });
  });
});
