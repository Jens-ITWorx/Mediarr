import { describe, expect, it } from "vitest";
import { indexerSilence, indexerSilenceText } from "./indexer-silence.js";

const base = { enabled: true, searches24h: 12, contribution: { windowDays: 14, grabs: 0 } };

describe("indexer without new items (FE074)", () => {
  it("flags an enabled, searched indexer whose window counted zero grabs", () => {
    expect(indexerSilence(base)).toEqual({ windowDays: 14, searches24h: 12 });
    expect(indexerSilenceText({ windowDays: 14, searches24h: 12 })).toContain("14");
  });
  it("states nothing when the evidence is missing, disabled, unsearched or contributing", () => {
    expect(indexerSilence({ ...base, contribution: undefined })).toBeNull();
    expect(indexerSilence({ ...base, enabled: false })).toBeNull();
    expect(indexerSilence({ ...base, searches24h: 0 })).toBeNull();
    expect(indexerSilence({ ...base, searches24h: Number.NaN })).toBeNull();
    expect(indexerSilence({ ...base, contribution: { windowDays: 14, grabs: 3 } })).toBeNull();
    expect(indexerSilence({ ...base, contribution: { windowDays: 0, grabs: 0 } })).toBeNull();
  });
});
