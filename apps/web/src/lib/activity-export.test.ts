import { describe, expect, it } from "vitest";
import { activityCsv, activityExportFileName, csvCell } from "./activity-export.js";

describe("activity history CSV (OP022)", () => {
  it("quotes separators and neutralises formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('a "b", c')).toBe('"a ""b"", c"');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell(null)).toBe("");
    expect(csvCell(42)).toBe("42");
  });

  it("writes one header and one line per item", () => {
    const csv = activityCsv([
      {
        entityTitle: "Dune.2021.2160p",
        entityRef: "movie:1",
        representation: "2160p",
        client: { id: "c", name: "qBit", kind: "qbittorrent" },
        source: "Indexer A",
        phase: "COMPLETED",
        state: "imported",
        startedAt: "2026-11-01T10:00:00.000Z",
        completedAt: "2026-11-01T10:42:00.000Z",
      },
    ]);
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("Dune.2021.2160p,movie:1,2160p,qBit,Indexer A,");
    expect(lines[1]).toContain("2026-11-01T10:42:00.000Z");
  });

  it("names the file after the day", () => {
    expect(activityExportFileName(new Date("2026-11-06T12:00:00Z"))).toBe("mediarr-activity-2026-11-06.csv");
  });
});
