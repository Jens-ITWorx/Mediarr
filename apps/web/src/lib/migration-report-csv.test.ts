import { describe, expect, it } from "vitest";
import { allSonarrHolds, migrationReportCsv } from "./migration-report-csv.js";
import { csvLines } from "./csv.js";

describe("migration report CSV (ST121)", () => {
  it("writes every finding of every kind under one header", () => {
    const csv = migrationReportCsv({
      mode: "preview",
      domain: "series",
      findings: {
        unmatched: [{ title: "Show", externalId: "tvdb:1", season: 2, episodes: [1, 2], donorPath: "/tv/Show", reason: "no match" }],
        missingOnDisk: [{ title: "Film, The", externalId: "tmdb:9", donorPath: "/m/f.mkv", reason: "gone" }],
        unverifiable: [],
        sizeMismatch: [],
      },
    });
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe("unmatched,Show,tvdb:1,2,1 2,/tv/Show,,no match,series preview");
    expect(lines[2]).toContain('"Film, The"');
  });

  it("ends every line with CRLF", () => {
    expect(csvLines([["a", 1], [null, "b"]])).toBe("a,1\r\n,b\r\n");
  });

  it("exports held files across pages including an older sample with sparse fields", async () => {
    const finding = { donorPath: "/Series/a.mkv", reason: "local-file-owner-conflict" };
    const calls: number[] = [];
    const held = await allSonarrHolds(2, async after => {
      calls.push(after);
      return { findings: [{ ...finding, donorPath: after ? "/Series/b.mkv" : finding.donorPath }], nextAfter: after ? null : 1 };
    });
    expect(calls).toEqual([0, 1]);
    const csv = migrationReportCsv({ mode: "apply", domain: "series", findings: {
      unmatched: [], missingOnDisk: [], sizeMismatch: [], unverifiable: [], sonarrHeld: held,
    } });
    expect(csv).toContain("sonarrHeld,,,,,/Series/b.mkv,,local-file-owner-conflict,series apply");
    await expect(allSonarrHolds(3, async () => ({ findings: [finding], nextAfter: null }))).rejects.toThrow();
    await expect(allSonarrHolds(3, async () => ({ findings: [finding], nextAfter: 1 }))).rejects.toThrow();
  });
});
