import { describe, expect, it } from "vitest";
import {
  bookSeriesGroups,
  knownMissingFormats,
  sameKnownFormatFacts,
  toggleRequiredFormatMonitoring,
  type BookSeriesAuthor,
} from "./book-series.js";

const authors: BookSeriesAuthor[] = [
  {
    identityId: "a1",
    name: "Writer A",
    monitored: true,
    works: [
      {
        identityId: "later",
        title: "Second",
        seriesName: "Saga",
        seriesPosition: 2,
        year: null,
        formats: [{ format: "epub", requirement: "required", state: "wanted", monitored: true }],
      },
      {
        identityId: "unknown",
        title: "Unknown position",
        seriesName: "Saga",
        seriesPosition: null,
        year: null,
        formats: [],
      },
      {
        identityId: "early",
        title: "First",
        seriesName: "Saga",
        seriesPosition: 1.5,
        year: null,
        formats: [],
      },
    ],
  },
  {
    identityId: "a2",
    name: "Writer B",
    monitored: false,
    works: [
      {
        identityId: "other",
        title: "Other Saga",
        seriesName: "Saga",
        seriesPosition: 1,
        year: null,
        formats: [],
      },
    ],
  },
];

describe("curated Book series view model", () => {
  it("keeps same-named series separate by author and sorts exact fractional positions with unknown last", () => {
    const groups = bookSeriesGroups(authors);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.works.map((work) => work.identityId)).toEqual(["early", "later", "unknown"]);
    expect(groups[0]!.works).toHaveLength(3);
  });

  it("reports only explicitly wanted required formats and preserves unknown format coverage", () => {
    expect(knownMissingFormats(authors[0]!.works[0]!)).toEqual(["epub"]);
    expect(knownMissingFormats(authors[0]!.works[1]!)).toEqual([]);
    expect(authors[0]!.works[1]!.formats).toEqual([]);
  });

  it("follows only known required targets and preserves optional intent", () => {
    const targets = [
      { requirement: "required", monitored: false, format: "epub" },
      { requirement: "optional", monitored: false, format: "pdf" },
    ];
    expect(toggleRequiredFormatMonitoring(targets)).toEqual([
      { requirement: "required", monitored: true, format: "epub" },
      { requirement: "optional", monitored: false, format: "pdf" },
    ]);
    expect(
      toggleRequiredFormatMonitoring([{ requirement: "optional", monitored: false }])
    ).toBeNull();
  });

  it("matches detail format facts independent of row ordering and refuses stale facts", () => {
    const detail = [
      {
        id: "pdf-id",
        format: "pdf",
        requirement: "optional",
        state: "wanted",
        monitored: false,
        editionId: "ed-pdf",
        qualityProfileId: "qp",
      },
      {
        id: "epub-id",
        format: "epub",
        requirement: "required",
        state: "wanted",
        monitored: true,
        editionId: null,
        qualityProfileId: null,
      },
    ];
    const catalog = [
      { format: "epub", requirement: "required", state: "wanted", monitored: true },
      {
        format: "pdf",
        requirement: "optional",
        state: "wanted",
        monitored: false,
        editionId: "ed-pdf",
        qualityProfileId: "qp",
      },
    ];
    expect(sameKnownFormatFacts(detail, catalog)).toBe(true);
    expect(sameKnownFormatFacts(detail, [...catalog, catalog[0]!])).toBe(false);
    expect(
      sameKnownFormatFacts(
        detail,
        catalog.map((target, index) => (index === 0 ? { ...target, monitored: false } : target))
      )
    ).toBe(false);
  });
});
