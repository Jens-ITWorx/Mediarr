import { describe, expect, it } from "vitest";
import {
  certainMatch,
  defaultSeasonSelection,
  episodeLabel,
  seasonGroup,
  seasonSubmission,
  type WorkbenchCandidateEvidence,
} from "./workbench-certain.js";

function movie(over: Partial<WorkbenchCandidateEvidence> = {}): WorkbenchCandidateEvidence {
  return {
    filePath: "/downloads/Dune.2021.mkv",
    fileName: "Dune.2021.mkv",
    sizeBytes: 8_000,
    status: "matched",
    confidence: 0.92,
    reason: null,
    match: {
      domain: "movie",
      title: "Dune (2021)",
      evidence: [
        { signal: "title", detail: "Dune" },
        { signal: "year", detail: "2021" },
      ],
      fields: { year: 2021 },
    },
    alternatives: [],
    ownership: {
      classification: "torrent-only",
      torrentOwned: true,
      owners: [{ ownerKind: "torrent", ownerRef: "abc" }],
    },
    importStrategy: "hardlink",
    destinationPreview: "/movies/Dune (2021)/Dune (2021).mkv",
    representationTarget: null,
    ...over,
  };
}

function episode(
  n: number | null,
  over: Partial<WorkbenchCandidateEvidence> = {}
): WorkbenchCandidateEvidence {
  return movie({
    filePath: `/downloads/Show.S02/Show.S02E${n ?? "xx"}.mkv`,
    fileName: `Show.S02E${n ?? "xx"}.mkv`,
    match: {
      domain: "episode",
      title: "Show",
      evidence: [{ signal: "episode", detail: `S2E${n}` }],
      fields: { season: 2, episodes: n === null ? [] : [n], airDate: null },
    },
    destinationPreview: `/tv/Show/Season 02/Show - S02E${n}.mkv`,
    ...over,
  });
}

describe("certain match (OP092)", () => {
  it("accepts one high-confidence proposal with ownership evidence and explains why", () => {
    const verdict = certainMatch(movie());
    expect(verdict.certain).toBe(true);
    if (!verdict.certain) return;
    expect(verdict.title).toBe("Dune (2021)");
    expect(verdict.reasons).toEqual([
      { kind: "confidence", percent: 92 },
      { kind: "single" },
      { kind: "ownership", classification: "torrent-only", preserveSource: true },
      { kind: "target", path: "/movies/Dune (2021)/Dune (2021).mkv" },
      { kind: "evidence", signal: "title", detail: "Dune" },
      { kind: "evidence", signal: "year", detail: "2021" },
    ]);
  });

  it("keeps everything ambiguous in the review flow", () => {
    const blocker = (c: WorkbenchCandidateEvidence, overridden = false) => {
      const verdict = certainMatch(c, { overridden });
      return verdict.certain ? null : verdict.blocker;
    };
    expect(blocker(movie(), true)).toBe("override");
    expect(blocker(movie({ ownership: null }))).toBe("notImportable");
    expect(blocker(movie({ destinationPreview: null }))).toBe("notImportable");
    expect(blocker(movie({ sizeBytes: 0 }))).toBe("notImportable");
    expect(blocker(movie({ status: "review" }))).toBe("notImportable");
    expect(blocker(movie({ reason: "repair: missing file" }))).toBe("warning");
    expect(blocker(movie({ confidence: 0.84 }))).toBe("lowConfidence");
    expect(
      blocker(movie({ alternatives: [{ domain: "episode", title: "Dune", confidence: 0.5 }] }))
    ).toBe("competing");
    expect(
      blocker(
        movie({ ownership: { classification: "library-only", torrentOwned: false, owners: [] } })
      )
    ).toBe("ownership");
    expect(
      blocker(movie({ ownership: { classification: "unknown", torrentOwned: false, owners: [] } }))
    ).toBe("ownership");
    expect(blocker(episode(null))).toBe("episodeIncomplete");
  });

  it("names an episode with its season and episode", () => {
    const verdict = certainMatch(episode(3));
    expect(verdict.certain && verdict.title).toBe("Show · S02E03");
  });

  it("ignores a weak alternative below the review floor", () => {
    expect(
      certainMatch(movie({ alternatives: [{ domain: "music", title: "x", confidence: 0.2 }] }))
        .certain
    ).toBe(true);
  });
});

describe("season folder (OP096)", () => {
  const importable = (c: WorkbenchCandidateEvidence) =>
    c.status === "matched" && c.destinationPreview !== null;

  it("groups one series season, sorted by episode, with matched rows checked", () => {
    const group = seasonGroup(
      [
        episode(3),
        episode(1),
        episode(2, { confidence: 0.7 }),
        episode(4, { alternatives: [{ domain: "movie", title: "Show", confidence: 0.6 }] }),
        episode(5, {
          status: "review",
          reason: "low confidence — review",
          destinationPreview: null,
        }),
        movie({
          filePath: "/downloads/Show.S02/info.nfo",
          fileName: "info.nfo",
          status: "unsupported",
          match: null,
        }),
      ],
      importable
    );
    expect(group).not.toBeNull();
    expect(group!.series).toBe("Show");
    expect(group!.season).toBe(2);
    expect(
      group!.rows.map((row) => [row.episodeLabel, row.state, row.selectable, row.defaultChecked])
    ).toEqual([
      ["S02E01", "certain", true, true],
      ["S02E02", "matched", true, true],
      ["S02E03", "certain", true, true],
      ["S02E04", "ambiguous", true, false],
      ["S02E05", "blocked", false, false],
    ]);
    expect([...defaultSeasonSelection(group)].length).toBe(3);
  });

  it("is no season when titles, seasons or media kinds differ", () => {
    expect(seasonGroup([episode(1)], importable)).toBeNull();
    expect(seasonGroup([episode(1), movie()], importable)).toBeNull();
    expect(
      seasonGroup(
        [
          episode(1),
          episode(2, {
            match: {
              domain: "episode",
              title: "Other",
              evidence: [],
              fields: { season: 2, episodes: [2] },
            },
          }),
        ],
        importable
      )
    ).toBeNull();
    expect(
      seasonGroup(
        [
          episode(1),
          episode(2, {
            match: {
              domain: "episode",
              title: "Show",
              evidence: [],
              fields: { season: 3, episodes: [2] },
            },
          }),
        ],
        importable
      )
    ).toBeNull();
  });

  it("submits only checked selectable rows and executes straight away only when all are certain", () => {
    const group = seasonGroup(
      [
        episode(1),
        episode(2, { confidence: 0.7 }),
        episode(3, { status: "review", destinationPreview: null }),
      ],
      importable
    )!;
    const all = new Set(group.rows.map((row) => row.filePath));
    const submitted = seasonSubmission(group, all);
    expect(submitted.paths.size).toBe(2);
    expect(submitted.executeWhenClean).toBe(false);
    const onlyCertain = seasonSubmission(group, new Set([group.rows[0]!.filePath]));
    expect(onlyCertain.executeWhenClean).toBe(true);
    expect(seasonSubmission(group, new Set()).executeWhenClean).toBe(false);
  });

  it("counts explicitly chosen ambiguous rows", () => {
    const group = seasonGroup(
      [
        episode(1),
        episode(2, { alternatives: [{ domain: "movie", title: "x", confidence: 0.5 }] }),
      ],
      importable
    )!;
    const submitted = seasonSubmission(group, new Set(group.rows.map((row) => row.filePath)));
    expect(submitted.ambiguous).toBe(1);
    expect(submitted.executeWhenClean).toBe(false);
  });

  it("labels episodes and air dates", () => {
    expect(episodeLabel({ season: 1, episodes: [1, 2] })).toBe("S01E01-E02");
    expect(episodeLabel({ season: null, episodes: [], airDate: "2024-01-02" })).toBe("2024-01-02");
    expect(episodeLabel(undefined)).toBeNull();
  });
});
