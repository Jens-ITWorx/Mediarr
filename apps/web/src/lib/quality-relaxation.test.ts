import { describe, expect, it } from "vitest";
import { readRelaxationOptions, relaxationEffect, relaxationSupported } from "./quality-relaxation.js";

const answer = {
  resourceRef: "movie:1",
  representation: null,
  eligible: true,
  reason: null,
  profile: { id: "p", name: "HD", allowed: ["WEBDL-1080p"], cutoff: "WEBDL-1080p", upgradesAllowed: true },
  choices: ["WEBDL-720p", "SD"],
  history: [
    { id: "r1", extraQuality: "WEBDL-720p", representation: null, status: "no_result", outcome: "no acceptable candidate",
      createdAt: "2026-11-01T00:00:00.000Z", expiresAt: "2026-11-02T00:00:00.000Z", finishedAt: "2026-11-01T01:00:00.000Z", grabId: null },
  ],
};

describe("OP082 quality relaxation reader", () => {
  it("supports only movies and episodes", () => {
    expect(relaxationSupported("movie:abc")).toBe(true);
    expect(relaxationSupported("episode:abc")).toBe(true);
    expect(relaxationSupported("book-work:abc")).toBe(false);
    expect(relaxationSupported(null)).toBe(false);
  });

  it("reads a valid answer", () => {
    const options = readRelaxationOptions(answer);
    expect(options.eligible).toBe(true);
    expect(options.choices).toEqual(["WEBDL-720p", "SD"]);
    expect(options.history[0]?.status).toBe("no_result");
  });

  it("never trusts eligibility without an offered quality", () => {
    expect(readRelaxationOptions({ ...answer, choices: [] }).eligible).toBe(false);
  });

  it("rejects unknown statuses, reasons and malformed profiles", () => {
    expect(() => readRelaxationOptions({ ...answer, reason: "because" })).toThrow();
    expect(() => readRelaxationOptions({ ...answer, history: [{ ...answer.history[0], status: "maybe" }] })).toThrow();
    expect(() => readRelaxationOptions({ ...answer, profile: { allowed: "all" } })).toThrow();
    expect(() => readRelaxationOptions(null)).toThrow();
  });

  it("explains the effect and warns when upgrades are off", () => {
    const options = readRelaxationOptions(answer);
    const text = relaxationEffect(options, "WEBDL-720p", 24);
    expect(text).toContain("WEBDL-720p");
    expect(text).toContain("24");
    expect(text).toContain("WEBDL-1080p");
    const noUpgrades = readRelaxationOptions({ ...answer, profile: { ...answer.profile, upgradesAllowed: false } });
    expect(relaxationEffect(noUpgrades, "SD", 4).length).toBeGreaterThan(text.length);
  });
});
