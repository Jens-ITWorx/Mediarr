import { describe, expect, it } from "vitest";
import { sidecarSuffix } from "./pipeline.js";
import { creatorDownloadAssets, readCreatorSourceExtras } from "./policy.js";

describe("OM120 creator extras", () => {
  it("keeps the long-standing default when a source chose nothing", () => {
    expect(creatorDownloadAssets(null)).toEqual({
      infoJson: true,
      thumbnail: true,
      nfo: true,
      chapters: true,
      subtitles: [],
      description: false,
    });
  });
  it("requests every subtitle track except live chat, and the description file", () => {
    expect(creatorDownloadAssets({ subtitles: true, description: true })).toMatchObject({
      subtitles: ["all", "-live_chat"],
      description: true,
      chapters: true,
    });
  });
  it("reads stored extras defensively", () => {
    expect(readCreatorSourceExtras(undefined)).toBeNull();
    expect(readCreatorSourceExtras({ subtitles: "yes", description: true })).toEqual({
      subtitles: false,
      description: true,
    });
  });
  it("keeps the language tag in subtitle targets so tracks do not collide", () => {
    expect(sidecarSuffix("subtitle", "/staging/abc123.en.vtt")).toBe(".en.vtt");
    expect(sidecarSuffix("subtitle", "/staging/abc123.nl-NL.srt")).toBe(".nl-NL.srt");
    expect(sidecarSuffix("subtitle", "/staging/abc123.vtt")).toBe(".vtt");
    expect(sidecarSuffix("description", "/staging/abc123.description")).toBe(".description");
  });
});
