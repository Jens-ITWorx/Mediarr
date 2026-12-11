import { describe, expect, it } from "vitest";
import { AudiobookQualityPolicySchema } from "./audiobook-quality-policy.js";

const target = { version: 1, tier: "lossy", codec: "aac" };
describe("Audiobook quality policy v1", () => {
  it("retains the exact existing rendition goal and optional inclusive byte bounds", () => {
    for (const sizeBytes of [
      undefined,
      { min: 0 },
      { max: 1 },
      { min: 10, max: 10 },
      { max: Number.MAX_SAFE_INTEGER },
    ]) {
      const value = { version: 1, target, ...(sizeBytes ? { sizeBytes } : {}) };
      expect(AudiobookQualityPolicySchema.parse(value)).toEqual(value);
    }
    expect(
      AudiobookQualityPolicySchema.parse({ version: 1, target: { version: 1, tier: "lossless" } })
        .target
    ).toEqual({ version: 1, tier: "lossless" });
  });
  it.each([
    null,
    {},
    { version: 2, target },
    { version: 1, target, extra: true },
    { version: 1, target: { ...target, tier: "lossless" } },
    { version: 1, target: { ...target, codec: "m4b" } },
    { version: 1, target: { ...target, codec: "AAC" } },
    { version: 1, target: { ...target, minimum: "lossy" } },
    ...[
      {},
      { min: -1 },
      { max: 0 },
      { min: 2, max: 1 },
      { min: 1.5 },
      { max: Infinity },
      { min: NaN },
      { max: Number.MAX_SAFE_INTEGER + 1 },
      { min: "1" },
      { unit: "GiB", max: 1 },
    ].map((sizeBytes) => ({ version: 1, target, sizeBytes })),
  ])("rejects malformed or non-exact policy %#", (value) => {
    expect(AudiobookQualityPolicySchema.safeParse(value).success).toBe(false);
  });
});
