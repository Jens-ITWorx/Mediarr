import { describe, expect, it } from "vitest";
import { videoRecoveryBindBodySchema } from "./videoRecovery.js";

const base = {
  rootId: "series-root",
  relativePath: "The.Bear.S01E01-E02.mkv",
  candidateId: "candidate-e01-e02-proof",
};

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";

describe("video recovery bind request", () => {
  it("accepts one legacy target or a bounded explicit target set", () => {
    expect(videoRecoveryBindBodySchema.parse({ ...base, targetId: first }).targetId).toBe(first);
    expect(
      videoRecoveryBindBodySchema.parse({ ...base, targetIds: [first, second] }).targetIds
    ).toEqual([first, second]);
  });

  it("rejects ambiguous, empty, duplicate, and oversized target selections", () => {
    expect(() => videoRecoveryBindBodySchema.parse(base)).toThrow();
    expect(() =>
      videoRecoveryBindBodySchema.parse({ ...base, targetId: first, targetIds: [second] })
    ).toThrow();
    expect(() => videoRecoveryBindBodySchema.parse({ ...base, targetIds: [] })).toThrow();
    expect(() =>
      videoRecoveryBindBodySchema.parse({ ...base, targetIds: [first, first] })
    ).toThrow();
    expect(() =>
      videoRecoveryBindBodySchema.parse({
        ...base,
        targetIds: Array.from(
          { length: 21 },
          (_, index) => `${String(index + 1).padStart(8, "0")}-1111-4111-8111-111111111111`
        ),
      })
    ).toThrow();
  });
});
