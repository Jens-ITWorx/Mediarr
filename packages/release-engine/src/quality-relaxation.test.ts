import { describe, expect, it } from "vitest";
import { relaxPolicyForQuality, relaxableQualities } from "./quality-relaxation.js";

const profile = {
  allowedQualities: ["WEBDL-1080p", "Bluray-1080p"] as const,
  cutoff: "Bluray-1080p" as const,
  qualityGroups: null,
};

describe("OP082 quality relaxation", () => {
  it("offers only not-yet-allowed qualities below the cutoff, best first, never CAM/TELESYNC", () => {
    const choices = relaxableQualities({ ...profile, allowedQualities: [...profile.allowedQualities] });
    expect(choices[0]).toBe("WEBRip-1080p");
    expect(choices).toContain("WEBDL-720p");
    expect(choices).not.toContain("WEBDL-1080p");
    expect(choices).not.toContain("Bluray-1080p");
    expect(choices).not.toContain("Remux-2160p");
    expect(choices).not.toContain("CAM");
    expect(choices).not.toContain("TELESYNC");
  });

  it("adds exactly one quality and leaves cutoff and everything else untouched", () => {
    const policy = { ...profile, allowedQualities: [...profile.allowedQualities], upgradesAllowed: true };
    const relaxed = relaxPolicyForQuality(policy, "WEBDL-720p");
    expect(relaxed.allowedQualities).toEqual(["WEBDL-1080p", "Bluray-1080p", "WEBDL-720p"]);
    expect(relaxed.cutoff).toBe("Bluray-1080p");
    expect(relaxed.upgradesAllowed).toBe(true);
    expect(policy.allowedQualities).toEqual(["WEBDL-1080p", "Bluray-1080p"]);
  });

  it("fails closed for a quality above the cutoff, already allowed or unknown", () => {
    const policy = { ...profile, allowedQualities: [...profile.allowedQualities] };
    expect(relaxPolicyForQuality(policy, "Remux-2160p")).toBe(policy);
    expect(relaxPolicyForQuality(policy, "WEBDL-1080p")).toBe(policy);
    expect(relaxPolicyForQuality(policy, "CAM")).toBe(policy);
    expect(relaxPolicyForQuality(policy, "nonsense")).toBe(policy);
  });

  it("ranks through quality groups when the profile defines them", () => {
    const grouped = {
      allowedQualities: ["WEBDL-1080p" as const],
      cutoff: "WEBDL-1080p" as const,
      qualityGroups: [
        ["CAM"], ["TELESYNC"], ["SD"], ["DVD"], ["HDTV-720p", "WEBRip-720p", "WEBDL-720p", "Bluray-720p"],
        ["HDTV-1080p", "WEBRip-1080p", "WEBDL-1080p", "Bluray-1080p"], ["Remux-1080p"],
        ["HDTV-2160p", "WEBRip-2160p", "WEBDL-2160p", "Bluray-2160p"], ["Remux-2160p"],
      ] as never,
    };
    const choices = relaxableQualities(grouped);
    // same-group siblings of the cutoff do not rank below it
    expect(choices).not.toContain("WEBRip-1080p");
    expect(choices).toContain("WEBDL-720p");
  });
});
