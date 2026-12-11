import { describe, expect, it } from "vitest";
import {
  newReleaseRestrictionDraft,
  parseReleaseRestrictionProfileFilter,
  validateReleaseRestrictionDraft,
} from "./release-restrictions.js";

const profileId = "29d4b238-8282-4f70-b5c4-f8f6ea2e5a4d";

describe("release restriction profile context", () => {
  it("accepts only a canonical UUID profile filter", () => {
    expect(parseReleaseRestrictionProfileFilter({ profileId })).toEqual({
      profileId,
      invalid: false,
    });
    expect(parseReleaseRestrictionProfileFilter({ profileId: "https://example.test/" })).toEqual({
      profileId: null,
      invalid: true,
    });
    expect(parseReleaseRestrictionProfileFilter({ returnTo: "/admin" })).toEqual({
      profileId: null,
      invalid: false,
    });
  });

  it("defaults a new draft to a selected profile and keeps it disabled", () => {
    const draft = newReleaseRestrictionDraft(profileId);

    expect(draft.scopeType).toBe("profile");
    expect(draft.scopeId).toBe(profileId);
    expect(draft.enabled).toBe(false);
  });

  it("defaults an unfiltered draft to the indexed global scope", () => {
    const draft = newReleaseRestrictionDraft(null);

    expect(draft.scopeType).toBe("global");
    expect(draft.scopeId).toBe("");
    expect(draft.enabled).toBe(false);
  });
});

describe("release restriction draft validation", () => {
  it("rejects a preference rule without a positive preference score", () => {
    const draft = {
      ...newReleaseRestrictionDraft(null),
      name: "Prefer the director's cut",
      mode: "prefer" as const,
      alternatives: [{ type: "phrase" as const, value: "Director's Cut", flags: "" as const }],
      preferenceScore: 0,
    };

    expect(validateReleaseRestrictionDraft(draft).valid).toBe(false);
    expect(validateReleaseRestrictionDraft({ ...draft, preferenceScore: 150 }).valid).toBe(true);
  });

  it("requires an explicit scope when repairing a malformed stored rule", () => {
    const draft = {
      ...newReleaseRestrictionDraft(null),
      name: "Recovered rule",
      scopeType: "" as const,
      alternatives: [{ type: "phrase" as const, value: "web-dl", flags: "" as const }],
    };

    expect(validateReleaseRestrictionDraft(draft).valid).toBe(false);
    expect(validateReleaseRestrictionDraft({ ...draft, scopeType: "global" }).valid).toBe(true);
  });
});

describe("zod-free profile filter parity (audit W2)", () => {
  it("accepts exactly the profile ids the contract schema accepts", async () => {
    const { releaseRestrictionScopeSchema } = await import("@mediarr/contracts");
    const samples = [
      profileId,
      profileId.toUpperCase(),
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "29d4b238-8282-0f70-b5c4-f8f6ea2e5a4d",
      "29d4b238-8282-4f70-75c4-f8f6ea2e5a4d",
      "29d4b238-8282-4f70-b5c4-f8f6ea2e5a4",
      "not-a-uuid",
    ];
    for (const sample of samples) {
      const schemaAccepts = releaseRestrictionScopeSchema.safeParse({
        type: "profile",
        id: sample.toLowerCase(),
      }).success;
      expect(parseReleaseRestrictionProfileFilter({ profileId: sample }).invalid).toBe(
        !schemaAccepts
      );
    }
  });
});
