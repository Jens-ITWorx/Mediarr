import { describe, expect, it } from "vitest";
import { groupHistory, historySentence, historyTypeLabel, releaseFormatHint } from "./history-sentence.js";
import { englishCatalog } from "../i18n/messages.js";

const base = {
  type: "acquisition",
  phase: "COMPLETED" as const,
  state: "imported",
  entityTitle: "Artist - Album (2003) [FLAC 24-96]",
  representation: null,
  source: "Indexer X",
  client: null,
  error: null,
};

describe("OM018 history sentences", () => {
  it("reads the advertised format from a release title", () => {
    expect(releaseFormatHint("Artist - Album [FLAC 24-96]")).toBe("FLAC 24/96");
    expect(releaseFormatHint("Artist - Album 24bit FLAC")).toBe("FLAC 24");
    expect(releaseFormatHint("Artist - Album FLAC")).toBe("FLAC");
    expect(releaseFormatHint("Artist - Album MP3 320")).toBe("MP3 320");
    expect(releaseFormatHint("Artist - Album (MP3 V0)")).toBe("MP3 V0");
    expect(releaseFormatHint("Artist - Album")).toBeNull();
  });
  it("turns download rows into one readable sentence with source and actor", () => {
    expect(historySentence(base)).toBe("FLAC 24/96 downloaded and imported via Indexer X");
    expect(historySentence({ ...base, actor: { kind: "user", name: "jens" } })).toBe(
      "FLAC 24/96 downloaded and imported via Indexer X, by jens"
    );
    expect(historySentence({ ...base, entityTitle: "Plain", source: null, actor: { kind: "system", name: null } })).toBe(
      "Release downloaded and imported, automatically"
    );
    expect(
      historySentence({
        ...base,
        phase: "FAILED",
        error: { code: "x", whatHappened: "Client refused", why: "", mediarrAction: "", userActionRequired: false },
      })
    ).toBe("FLAC 24/96 download failed via Indexer X: Client refused");
  });
  it("falls back to label and state for non-download events", () => {
    expect(
      historySentence({ ...base, type: "music.assign", entityTitle: "Music album", representation: "Track links: 0 to 12", source: "Music audit" })
    ).toBe("Music album: Track links: 0 to 12 via Music audit");
    expect(historySentence({ ...base, type: "job", entityTitle: "", state: "metadata_refreshed", source: null })).toBe(
      "metadata refreshed"
    );
  });
});

describe("groupHistory (AU-E11)", () => {
  it("keeps contextual history wording while using the shared job vocabulary", () => {
    expect(historyTypeLabel("library.scan")).toBe(englishCatalog["historyType.libraryScan"]);
    expect(historyTypeLabel("library.enrich")).toBe(englishCatalog["historyType.enrich"]);
    expect(historyTypeLabel("library.renamed")).toBe(englishCatalog["historyType.renamed"]);
    expect(historyTypeLabel("import.grab")).toBeNull();
    expect(historyTypeLabel("unknown.custom")).toBeNull();
  });
  const row = (updatedAt: string, extra: Record<string, unknown> = {}) => ({
    type: "series.sync-episodes", phase: "COMPLETED", state: "succeeded", error: null, updatedAt, ...extra,
  }) as never;
  it("collapses a run of identical routine rows and keeps the oldest date", () => {
    const groups = groupHistory([row("2026-11-10"), row("2026-11-09"), row("2026-11-08")]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 3, firstAt: "2026-11-08" });
  });
  it("never collapses failures and breaks a run at a different event", () => {
    const failed = { phase: "FAILED", state: "failed", error: { whatHappened: "x", why: "y" } };
    const groups = groupHistory([row("3"), row("2", failed), row("1", failed), row("0")]);
    expect(groups.map((g) => g.count)).toEqual([1, 1, 1, 1]);
  });
  it("does not collapse newly named import jobs as if they were routine history", () => {
    expect(groupHistory([row("2", { type: "import.grab" }), row("1", { type: "import.grab" })])).toHaveLength(2);
  });
});
