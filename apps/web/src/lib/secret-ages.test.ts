import { describe, expect, it } from "vitest";
import { isOldSecret, replaceTarget } from "./secret-ages.js";

describe("secret ages", () => {
  it("links each kind to where it is replaced", () => {
    expect(replaceTarget("indexer")).toEqual({ to: "/indexers" });
    expect(replaceTarget("download-client")).toEqual({ to: "/settings", hash: "download-clients" });
    expect(replaceTarget("integration")).toEqual({ to: "/integrations" });
  });
  it("flags secrets of a year or older", () => {
    expect(isOldSecret({ ageDays: 364 })).toBe(false);
    expect(isOldSecret({ ageDays: 365 })).toBe(true);
  });
});
