import { describe, expect, it } from "vitest";
import {
  describeSubtitleDomainDefault,
  migrationPlanKindLabel,
  subtitleDefaultWrite,
  subtitleDomainDefaultsSchema,
  type SubtitleDomainDefaultRow,
} from "./subtitle-domain-defaults.js";

const row = (overrides: Partial<SubtitleDomainDefaultRow>): SubtitleDomainDefaultRow => ({
  domain: "movie",
  configured: { state: "unset" },
  effective: { source: "first", profileId: "p1", profileName: "Oldest" },
  ...overrides,
});

describe("subtitle domain defaults (ST072)", () => {
  it("states the effective profile in words for every source", () => {
    expect(
      describeSubtitleDomainDefault(
        row({
          configured: { state: "set", profileId: "p2", profileName: "Dutch" },
          effective: { source: "domain", profileId: "p2", profileName: "Dutch" },
        })
      )
    ).toEqual({
      tone: "success",
      status: "Default set",
      sentence: "For movies: “Dutch” applies unless a quality slot names another profile.",
    });
    expect(describeSubtitleDomainDefault(row({ domain: "series" })).sentence).toBe(
      "No default set. For series the oldest profile, “Oldest”, applies unless a quality slot names another profile."
    );
    const invalid = describeSubtitleDomainDefault(
      row({
        configured: { state: "invalid", profileId: "gone", reason: "profile-missing" },
        effective: { source: "invalid", profileId: "gone" },
      })
    );
    expect(invalid.tone).toBe("warning");
    expect(invalid.status).toBe("Needs repair");
    expect(invalid.sentence).not.toContain("Oldest");
    expect(describeSubtitleDomainDefault(row({ effective: { source: "none" } })).status).toBe("No profile");
  });

  it("sends the reviewed value with every write", () => {
    expect(subtitleDefaultWrite(row({}), "p2")).toEqual({ profileId: "p2", expectedProfileId: null });
    expect(
      subtitleDefaultWrite(row({ configured: { state: "set", profileId: "p2", profileName: "Dutch" } }), "")
    ).toEqual({ profileId: null, expectedProfileId: "p2" });
    expect(
      subtitleDefaultWrite(row({ configured: { state: "invalid", profileId: null, reason: "malformed" } }), "p1")
    ).toEqual({ profileId: "p1" });
  });

  it("refuses an unknown response shape and labels the new plan item kind", () => {
    expect(subtitleDomainDefaultsSchema.safeParse({ fallback: null, domains: [{ domain: "movie" }] }).success).toBe(false);
    expect(migrationPlanKindLabel("subtitle-default")).toBe("Default subtitle profile");
    expect(migrationPlanKindLabel("subtitle-assignment")).toBe("Subtitle profile per title");
    expect(migrationPlanKindLabel("movie")).toBe("movie");
  });
});
