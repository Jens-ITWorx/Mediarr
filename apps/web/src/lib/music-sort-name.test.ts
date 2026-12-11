import { describe, expect, it } from "vitest";
import {
  createMusicSortNameChange,
  musicSortNameAccess,
  resolveMusicSortName,
} from "./music-sort-name.js";

describe("Music Artist sort-name snapshots", () => {
  it("preserves the exact current value for compare-and-swap review", () => {
    expect(resolveMusicSortName("  Current sort  ")).toBe("  Current sort  ");
  });

  it("rejects blank, malformed, overlong, or control-bearing current values", () => {
    expect(resolveMusicSortName(undefined)).toBeNull();
    expect(resolveMusicSortName(" \t ")).toBeNull();
    expect(resolveMusicSortName("x".repeat(301))).toBeNull();
    expect(resolveMusicSortName("Artist\nName")).toBeNull();
    expect(resolveMusicSortName(`Artist${String.fromCharCode(0x85)}Name`)).toBeNull();
    expect(resolveMusicSortName("x".repeat(300))).toBe("x".repeat(300));
  });
});

describe("Music Artist sort-name changes", () => {
  it("keeps the raw reviewed value as the CAS witness and trims only the desired value", () => {
    expect(createMusicSortNameChange("  Old order  ", "  New order  ")).toEqual({
      expectedSortName: "  Old order  ",
      sortName: "New order",
    });
  });

  it("does not send a write when outer-whitespace normalization leaves the value unchanged", () => {
    expect(createMusicSortNameChange("New order", "  New order  ")).toBeNull();
  });

  it("rejects invalid current values and blank, overlong, or control-bearing drafts", () => {
    expect(createMusicSortNameChange(null, "New order")).toBeNull();
    expect(createMusicSortNameChange("Old order", " \t ")).toBeNull();
    expect(createMusicSortNameChange("Old order", "x".repeat(301))).toBeNull();
    expect(createMusicSortNameChange("Old order", "New\norder")).toBeNull();
  });
});

describe("Music Artist sort-name access", () => {
  const ready = {
    sessionReady: true,
    isAdmin: true,
    observeReady: true,
    observe: false,
    detailReady: true,
    sortNameKnown: true,
  };

  it("allows editing only for a verified administrator with fresh detail and Observe-off state", () => {
    expect(musicSortNameAccess(ready)).toEqual({ allowed: true });
    expect(musicSortNameAccess({ ...ready, isAdmin: false })).toEqual({
      allowed: false,
      reason: "admin-required",
    });
    expect(musicSortNameAccess({ ...ready, sessionReady: false })).toEqual({
      allowed: false,
      reason: "session-unknown",
    });
    expect(musicSortNameAccess({ ...ready, observeReady: false })).toEqual({
      allowed: false,
      reason: "observe-unknown",
    });
    expect(musicSortNameAccess({ ...ready, observe: true })).toEqual({
      allowed: false,
      reason: "observe-active",
    });
    expect(musicSortNameAccess({ ...ready, detailReady: false })).toEqual({
      allowed: false,
      reason: "detail-unknown",
    });
    expect(musicSortNameAccess({ ...ready, sortNameKnown: false })).toEqual({
      allowed: false,
      reason: "sort-name-unknown",
    });
  });
});
