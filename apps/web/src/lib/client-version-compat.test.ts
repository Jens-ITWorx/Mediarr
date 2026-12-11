import { describe, expect, it } from "vitest";
import { clientVersionCompatibility } from "./client-version-compat.js";

describe("clientVersionCompatibility (ST058)", () => {
  it("accepts versions at or above the adapter minimum", () => {
    expect(clientVersionCompatibility("qbittorrent", "v4.6.2")).toEqual({ state: "supported", minimum: "4.1.0" });
    expect(clientVersionCompatibility("qbittorrent", "4.1.0")).toMatchObject({ state: "supported" });
    expect(clientVersionCompatibility("sabnzbd", "4.3.1")).toMatchObject({ state: "supported" });
  });
  it("flags versions below the minimum", () => {
    expect(clientVersionCompatibility("qbittorrent", "v4.0.4")).toEqual({ state: "unsupported", minimum: "4.1.0" });
    expect(clientVersionCompatibility("deluge", "1.3.15")).toMatchObject({ state: "unsupported" });
  });
  it("fails closed for unknown kinds, missing or unparseable versions", () => {
    expect(clientVersionCompatibility("aria2", "1.37.0")).toEqual({ state: "unknown" });
    expect(clientVersionCompatibility("qbittorrent", undefined)).toEqual({ state: "unknown" });
    expect(clientVersionCompatibility("qbittorrent", "dev-build")).toEqual({ state: "unknown" });
  });
});
