import { describe, expect, it } from "vitest";
import { musicFilenameEvidence, musicRemoteDiscConstraints } from "./music-filename-evidence.js";

describe("explicit Music filename claims", () => {
  it.each([
    "CD2/01 Opening.flac",
    "Disc 02\\01 Opening.flac",
    "Disk 2/01 Opening.flac",
    "CD2 - 01 Opening.flac",
  ])("reads %s without treating the disc as track evidence", (filename) => {
    expect(musicFilenameEvidence(filename)).toEqual({
      basename: "01 Opening.flac",
      discNumber: 2,
      conflict: false,
    });
  });
  it.each([
    "2026/01 Opening.flac",
    "02/01 Opening.flac",
    "1-01.flac",
    "01-02.flac",
    "01 Compact Disc 2.flac",
  ])("does not guess a disc from %s", (filename) => {
    expect(musicFilenameEvidence(filename)).toMatchObject({ discNumber: null, conflict: false });
  });
  it.each(["CD1/Disc 2 - 01.flac", "CD0/01.flac", "CD9007199254740992/01.flac"])(
    "refuses conflicting/invalid marker %s",
    (filename) => {
      expect(musicFilenameEvidence(filename).conflict).toBe(true);
    }
  );
  it("accepts corroborating parent and filename claims", () => {
    expect(musicFilenameEvidence("CD2/Disc 2 - 01.flac")).toEqual({
      basename: "01.flac",
      discNumber: 2,
      conflict: false,
    });
  });
});

describe("saved remote disc association", () => {
  const envelope = (names: string[]) =>
    JSON.stringify({
      version: 2,
      candidate: {
        files: names.map((filename) => ({ filename, extension: "flac" })),
      },
    });
  it("preserves a known disc when only the original basename survives locally", () => {
    expect([...musicRemoteDiscConstraints(envelope(["@@/CD2/01.flac"]), ["01.flac"])]).toEqual([
      ["01.flac", 2],
    ]);
  });
  it("requires explicit v3 rendition dispatch and never reinterprets it as legacy v2 evidence", () => {
    const saved = JSON.stringify({ ...JSON.parse(envelope(["@@/CD2/01.flac"])), version: 3 });
    expect(() => musicRemoteDiscConstraints(saved, ["01.flac"])).toThrow(/review/);
    expect([...musicRemoteDiscConstraints(saved, ["01.flac"], 3)]).toEqual([["01.flac", 2]]);
    expect(() => musicRemoteDiscConstraints(envelope(["@@/CD2/01.flac"]), ["01.flac"], 3)).toThrow(
      /review/
    );
  });
  it.each([
    { names: ["@@/CD1/01.flac", "@@/CD2/01.flac"], local: ["01.flac"] },
    { names: ["@@/CD1/01.flac"], local: ["01.flac", "01.flac"] },
    { names: ["@@/CD1/01.flac"], local: ["renamed.flac"] },
    { names: ["@@/CD1/Disc 2 - 01.flac"], local: ["Disc 2 - 01.flac"] },
  ])("refuses ambiguous, lost or conflicting associations", ({ names, local }) => {
    expect(() => musicRemoteDiscConstraints(envelope(names), local)).toThrow(/review/i);
  });
  it.each([
    "{}",
    "null",
    "[]",
    '{"version":2,"candidate":{"files":[null]}}',
    envelope(["x".repeat(4097)]),
  ])("bounds and validates stored evidence", (serialized) => {
    expect(() => musicRemoteDiscConstraints(serialized, ["01.flac"])).toThrow();
  });
  it("does not reinterpret unmarked legacy filename claims as disc authority", () => {
    expect([...musicRemoteDiscConstraints(envelope(["@@/01.flac"]), ["renamed.flac"])]).toEqual([]);
  });
  it("rejects oversize serialized or file-count evidence before association", () => {
    expect(() => musicRemoteDiscConstraints("x".repeat(24_000_001), [])).toThrow(/review/);
    expect(() =>
      musicRemoteDiscConstraints(envelope(Array.from({ length: 5001 }, () => "@@/CD1/01.flac")), [])
    ).toThrow(/review/);
    expect(() =>
      musicRemoteDiscConstraints(
        envelope(["@@/CD1/01.flac"]),
        Array.from({ length: 5001 }, () => "01.flac")
      )
    ).toThrow(/review/);
  });
  it("accepts the bounded 5000-file manifest with one unambiguous local file", () => {
    const names = Array.from({ length: 5000 }, (_, index) => `@@/CD1/${index}.flac`);
    expect([...musicRemoteDiscConstraints(envelope(names), ["4999.flac"])]).toEqual([
      ["4999.flac", 1],
    ]);
  });
});
