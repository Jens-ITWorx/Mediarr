import { describe, expect, it } from "vitest";
import { resumeStep } from "./onboarding-flow.js";

describe("resume onboarding (SN077)", () => {
  it("starts at the top of a fresh install", () => {
    expect(resumeStep([{ key: "indexers", done: false }, { key: "clients", done: false }])).toBeNull();
  });
  it("resumes at the first unfinished step", () => {
    expect(resumeStep([{ key: "indexers", done: true }, { key: "clients", done: false }, { key: "library", done: false }])).toBe("clients");
    expect(resumeStep([{ key: "indexers", done: false }, { key: "clients", done: true }])).toBe("indexers");
  });
  it("has nothing to resume once all is done", () => {
    expect(resumeStep([{ key: "indexers", done: true }, { key: "clients", done: true }])).toBeNull();
  });
});