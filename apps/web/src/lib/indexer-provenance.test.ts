import { describe, expect, it } from "vitest";
import { originLabel, parseIndexerProvenance, provenanceSummary } from "./indexer-provenance.js";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const entry = (id: string, origin: string, relaysThroughProwlarr = false) => ({
  id,
  name: id.toUpperCase(),
  origin,
  evidence: null,
  relaysThroughProwlarr,
});
const answer = (overrides: Record<string, unknown> = {}) => ({
  generatedAt: "2026-11-10T12:00:00.000Z",
  prowlarrConnected: true,
  latestReconcile: { reportId: "r", at: "2026-11-09T12:00:00.000Z", location: "http://prowlarr", missingInMediarr: 0 },
  indexers: [entry("a", "prowlarr", true), entry("b", "mediarr"), entry("c", "unknown")],
  counts: { total: 3, prowlarr: 1, mediarr: 1, unknown: 1, relaysThroughProwlarr: 1 },
  truncated: false,
  ...overrides,
});

describe("indexer provenance (ST043)", () => {
  it("accepts a consistent answer and labels origins in words", () => {
    const parsed = parseIndexerProvenance(answer());
    expect(parsed.indexers.map((row) => originLabel(row.origin))).toEqual([
      "Imported from Prowlarr",
      "Added in Mediarr",
      "Unknown origin",
    ]);
  });

  it("rejects contradictions instead of trusting them", () => {
    expect(() => parseIndexerProvenance(answer({ counts: { total: 3, prowlarr: 0, mediarr: 2, unknown: 1, relaysThroughProwlarr: 1 } }))).toThrow();
    expect(() => parseIndexerProvenance(answer({ indexers: [entry("a", "mediarr", true)], counts: { total: 1, prowlarr: 0, mediarr: 1, unknown: 0, relaysThroughProwlarr: 1 } }))).toThrow();
    expect(() => parseIndexerProvenance(answer({ indexers: [entry("a", "direct")] }))).toThrow();
    expect(() => parseIndexerProvenance(answer({ latestReconcile: { reportId: "r", at: "x", location: "", missingInMediarr: 0 } }))).toThrow();
    expect(() => parseIndexerProvenance(null)).toThrow();
  });

  it("says nothing is required when Prowlarr was never connected", () => {
    const parsed = parseIndexerProvenance(answer({ prowlarrConnected: false, latestReconcile: null }));
    expect(provenanceSummary(parsed, NOW)).toEqual([
      "Prowlarr was never connected, so Mediarr does not use it and nothing is required.",
    ]);
  });

  it("summarises the dependency, the reconcile, relays and unknowns", () => {
    const lines = provenanceSummary(parseIndexerProvenance(answer()), NOW);
    expect(lines[0]).toBe(
      "1 of 3 indexers still come from Prowlarr; Prowlarr can be switched off once Mediarr has its own copy of each (the reconcile shows missingInMediarr = 0)."
    );
    expect(lines[1]).toMatch(/^Latest comparison .*: 0 Prowlarr indexer/);
    expect(lines.some((line) => line.includes("stop working when Prowlarr is switched off"))).toBe(true);
    expect(lines.some((line) => line.includes("cannot prove"))).toBe(true);
  });

  it("an unreadable reconcile count says so instead of reading as zero", () => {
    const lines = provenanceSummary(
      parseIndexerProvenance(
        answer({ latestReconcile: { reportId: "r", at: "2026-11-09T12:00:00.000Z", location: "p", missingInMediarr: null } })
      ),
      NOW
    );
    expect(lines[1]).toMatch(/cannot be read/);
  });
});
