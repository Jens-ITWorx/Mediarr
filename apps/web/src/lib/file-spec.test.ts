import { describe, expect, it } from "vitest";
import { bitrateLabel, fileBitrate, hdrChips, resolutionChip, splitFilePath } from "./file-spec.js";

describe("HDR chips (FS040)", () => {
  it("names Dolby Vision with its profile and keeps other formats", () => {
    expect(hdrChips({ hdrFormats: ["HDR10", "DV"], dvProfile: 8 })).toEqual(["HDR10", "Dolby Vision profile 8"]);
    expect(hdrChips({ hdrFormats: ["DV"] })).toEqual(["Dolby Vision"]);
    expect(hdrChips({ hdrFormats: ["HLG", 3] })).toEqual(["HLG"]);
    expect(hdrChips({})).toEqual([]);
  });
});

describe("file bitrate (FS038)", () => {
  it("prefers the probe figure", () => {
    expect(fileBitrate({ bitrate: 8_000_000, durationSeconds: 100 }, 1, 1080)).toEqual({ bps: 8_000_000, estimated: false, low: false });
  });
  it("estimates from size and duration when the probe has none", () => {
    // 900 MB over 2 hours is 1 Mbps: low for 1080p
    expect(fileBitrate({ durationSeconds: 7200 }, 900_000_000, 1080)).toEqual({ bps: 1_000_000, estimated: true, low: true });
    expect(fileBitrate({ durationSeconds: 7200 }, 900_000_000, 720)?.low).toBe(false);
    expect(fileBitrate({}, 900_000_000, 1080)).toBeNull();
  });
  it("labels in Mbps or kbps and marks an estimate", () => {
    expect(bitrateLabel({ bps: 8_250_000, estimated: false }, String)).toBe("8.3 Mbps");
    expect(bitrateLabel({ bps: 640_000, estimated: true }, String)).toBe("about 640 kbps");
  });
});

describe("file path emphasis (VI031)", () => {
  it("splits folder and file name on either separator", () => {
    expect(splitFilePath("/media/Films/Dune (1984)/Dune.mkv")).toEqual({ folder: "/media/Films/Dune (1984)/", name: "Dune.mkv" });
    expect(splitFilePath("D:\\Films\\Dune.mkv")).toEqual({ folder: "D:\\Films\\", name: "Dune.mkv" });
    expect(splitFilePath("Dune.mkv")).toEqual({ folder: "", name: "Dune.mkv" });
  });
});

describe("resolution chip (AU-E02)", () => {
  it("classes a scope crop by its width", () => {
    expect(resolutionChip({ width: 3840, height: 1600 })).toBe("4K");
    expect(resolutionChip({ width: 1920, height: 800 })).toBe("1080p");
    expect(resolutionChip({ width: 1280, height: 536 })).toBe("720p");
  });
  it("keeps full-frame classes and unknown dimensions", () => {
    expect(resolutionChip({ width: 3840, height: 2160 })).toBe("4K");
    expect(resolutionChip({ width: 1440, height: 1080 })).toBe("1080p");
    expect(resolutionChip({ width: 720, height: 576 })).toBe("SD");
    expect(resolutionChip({})).toBeNull();
    expect(resolutionChip({ width: 0, height: 0 })).toBeNull();
  });
});
