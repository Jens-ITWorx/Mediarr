import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  buildSaveLibraryMetadataRequest,
  createLibraryMetadataDraft,
  isLibraryMetadataSnapshot,
  isMatchingLibraryMetadataAcknowledgment,
  isMatchingLibraryMetadataUnlockAcknowledgment,
  libraryMetadataRecoveryState,
  libraryMetadataRefreshTargets,
  sameLibraryMetadataReview,
  type LibraryMetadataDraft,
  type LibraryMetadataSnapshot,
} from "./edit-library-metadata.js";

const revision = "a".repeat(64);
const nextRevision = "b".repeat(64);

const albumId = "22222222-2222-4222-8222-222222222222";
function albumSnapshot(): Extract<LibraryMetadataSnapshot, { domain: "album" }> {
  return {
    identityId: albumId,
    domain: "album",
    title: "Album",
    year: 2001,
    firstReleaseDate: null,
    revision,
    access: { canEdit: true, reason: null },
    fields: {
      title: { ...field("Album"), field: "title", sourceProvider: "musicbrainz" },
      year: { ...field(2001), field: "year", sourceProvider: "musicbrainz" },
      firstReleaseDate: null,
    },
  };
}

describe("Album metadata evidence", () => {
  it.each([null, 2002])("rejects a known canonical date with incoherent year %s", (year) => {
    expect(
      isLibraryMetadataSnapshot(
        { ...albumSnapshot(), year, firstReleaseDate: "2001-02" },
        "album",
        albumId
      )
    ).toBe(false);
  });
  it("requires scoped album access without changing legacy snapshots", () => {
    const album = albumSnapshot();
    expect(isLibraryMetadataSnapshot(album, "album", albumId)).toBe(true);
    expect(isLibraryMetadataSnapshot({ ...album, access: undefined }, "album", albumId)).toBe(
      false
    );
    expect(
      isLibraryMetadataSnapshot(
        { ...album, access: { canEdit: false, reason: "Pending import" } },
        "album",
        albumId
      )
    ).toBe(true);
    expect(isLibraryMetadataSnapshot(album, "album", "other")).toBe(false);
  });
  it.each(["", "x".repeat(1001), "bad\nvalue"])("rejects malformed canonical title %s", (title) => {
    expect(isLibraryMetadataSnapshot({ ...albumSnapshot(), title }, "album", albumId)).toBe(false);
  });
  it.each([0, -1, 10000, 1.5, "2001"])("rejects invalid album year %s", (year) => {
    expect(isLibraryMetadataSnapshot({ ...albumSnapshot(), year }, "album", albumId)).toBe(false);
  });
  it.each([
    { field: "firstPublishedYear" },
    { sourceProvider: "x".repeat(257) },
    { sourceId: "x".repeat(1025) },
    { fetchedAt: "not a date" },
    { confidence: 1.01 },
    { stale: "false" },
    { value: 0 },
  ])("rejects malformed field evidence %j", (patch) => {
    const album = albumSnapshot();
    expect(
      isLibraryMetadataSnapshot(
        { ...album, fields: { ...album.fields, year: { ...album.fields.year, ...patch } } },
        "album",
        albumId
      )
    ).toBe(false);
  });
  it("compares full provenance/access even when a revision is reused", () => {
    const album = albumSnapshot();
    expect(sameLibraryMetadataReview(album, structuredClone(album))).toBe(true);
    expect(
      sameLibraryMetadataReview(album, { ...album, access: { canEdit: false, reason: "Observe" } })
    ).toBe(false);
    expect(
      sameLibraryMetadataReview(album, {
        ...album,
        fields: { ...album.fields, title: { ...album.fields.title!, sourceId: "changed" } },
      })
    ).toBe(false);
  });
  it("requires save acknowledgement scope, access, new revision, canonical value and manual lock", () => {
    const album = albumSnapshot();
    const request = { expectedRevision: revision, changes: { year: null } };
    const ack = {
      ...album,
      year: null,
      revision: nextRevision,
      fields: {
        ...album.fields,
        year: { ...album.fields.year!, value: null, locked: true, sourceProvider: "manual" },
      },
    };
    expect(isMatchingLibraryMetadataAcknowledgment(ack, "album", albumId, request, album)).toBe(
      true
    );
    for (const bad of [
      { ...ack, access: undefined },
      { ...ack, revision },
      { ...ack, year: 2001 },
      { ...ack, fields: album.fields },
    ])
      expect(isMatchingLibraryMetadataAcknowledgment(bad, "album", albumId, request, album)).toBe(
        false
      );
  });
  it("accepts only an unlock with unchanged canonical and provenance evidence", () => {
    const album = albumSnapshot();
    album.fields.title!.locked = true;
    const ack = {
      ...album,
      revision: nextRevision,
      fields: { ...album.fields, title: { ...album.fields.title!, locked: false } },
    };
    expect(
      isMatchingLibraryMetadataUnlockAcknowledgment(ack, "album", albumId, album, "title")
    ).toBe(true);
    expect(
      isMatchingLibraryMetadataUnlockAcknowledgment(
        { ...ack, year: null },
        "album",
        albumId,
        album,
        "title"
      )
    ).toBe(false);
  });
  it("refreshes Music mappings, quality, Files, Wanted and scoped History", () => {
    const keys = libraryMetadataRefreshTargets("album", albumId).map((target) => target.queryKey);
    for (const key of [
      "artist",
      "music",
      "music-track-mappings",
      "music-quality-policy",
      "music-file-assignments",
      "wanted",
      "activity",
      "activity-detail",
    ])
      expect(keys).toContainEqual([key]);
    expect(keys).toContainEqual(["media-history", `album:${albumId}`]);
  });
  it.each(["2001", "2001-02", "2000-02-29", "1900-02-28", "0001-01-01"])(
    "preserves date precision %s",
    (date) => {
      const album = albumSnapshot();
      const draft = {
        ...createLibraryMetadataDraft(album),
        year: String(Number(date.slice(0, 4))),
        firstReleaseDate: date,
      };
      expect(buildSaveLibraryMetadataRequest(album, draft).changes.firstReleaseDate).toBe(date);
      expect(
        createLibraryMetadataDraft({ ...album, firstReleaseDate: date }).firstReleaseDate
      ).toBe(date);
    }
  );
  it.each([
    "2001-02-29",
    "1900-02-29",
    "2001-04-31",
    "0000",
    "2001-00",
    "2001-13",
    "2001-1",
    "2001-01-1",
    "2001-01-01T00:00:00Z",
  ])("rejects malformed calendar date %s", (firstReleaseDate) => {
    const album = albumSnapshot();
    expect(isLibraryMetadataSnapshot({ ...album, firstReleaseDate }, "album", albumId)).toBe(false);
    expect(() =>
      buildSaveLibraryMetadataRequest(album, {
        ...createLibraryMetadataDraft(album),
        firstReleaseDate,
      })
    ).toThrow("dateInvalid");
  });
  it("requires nullable date and date provenance in every album snapshot", () => {
    const album = albumSnapshot();
    expect(
      isLibraryMetadataSnapshot({ ...album, firstReleaseDate: undefined }, "album", albumId)
    ).toBe(false);
    expect(
      isLibraryMetadataSnapshot(
        { ...album, fields: { ...album.fields, firstReleaseDate: undefined } },
        "album",
        albumId
      )
    ).toBe(false);
    expect(
      isLibraryMetadataSnapshot(
        {
          ...album,
          fields: {
            ...album.fields,
            firstReleaseDate: { ...field("2001-02-29"), field: "firstReleaseDate" },
          },
        },
        "album",
        albumId
      )
    ).toBe(false);
  });
  it("locks unchanged dates and unknown dates explicitly, and clears with null", () => {
    const album = { ...albumSnapshot(), firstReleaseDate: "2001-02" };
    expect(
      buildSaveLibraryMetadataRequest(album, {
        ...createLibraryMetadataDraft(album),
        lockFirstReleaseDate: true,
      }).changes
    ).toEqual({ firstReleaseDate: "2001-02" });
    expect(
      buildSaveLibraryMetadataRequest(album, {
        ...createLibraryMetadataDraft(album),
        firstReleaseDate: "  ",
      }).changes
    ).toEqual({ firstReleaseDate: null });
    const unknown = albumSnapshot();
    expect(
      buildSaveLibraryMetadataRequest(unknown, {
        ...createLibraryMetadataDraft(unknown),
        lockFirstReleaseDate: true,
      }).changes
    ).toEqual({ firstReleaseDate: null });
    expect(
      buildSaveLibraryMetadataRequest(snapshot, {
        ...createLibraryMetadataDraft(snapshot),
        firstReleaseDate: "2001",
        lockFirstReleaseDate: true,
        title: "Changed",
      }).changes
    ).toEqual({ title: "Changed" });
  });
  it("refuses contradictory final date/year edits while preserving omitted date drafts", () => {
    const album = { ...albumSnapshot(), firstReleaseDate: "2001-02" };
    for (const changes of [{ year: "2002" }, { year: "" }, { firstReleaseDate: "2002" }]) {
      expect(() =>
        buildSaveLibraryMetadataRequest(album, { ...createLibraryMetadataDraft(album), ...changes })
      ).toThrow("dateYearMismatch");
    }
    expect(
      buildSaveLibraryMetadataRequest(album, {
        ...createLibraryMetadataDraft(album),
        year: "2002",
        firstReleaseDate: "2002-03",
      }).changes
    ).toEqual({ year: 2002, firstReleaseDate: "2002-03" });
    expect(
      buildSaveLibraryMetadataRequest(album, {
        title: "Renamed",
        year: "2001",
        lockTitle: false,
        lockYear: false,
      }).changes
    ).toEqual({ title: "Renamed" });
  });
  it("binds review and save/unlock acknowledgements to date and provenance", () => {
    const album = albumSnapshot();
    const dateField = { ...field("2001-02", true), field: "firstReleaseDate" };
    const prior = {
      ...album,
      firstReleaseDate: "2001-02",
      fields: { ...album.fields, firstReleaseDate: dateField },
    };
    expect(sameLibraryMetadataReview(prior, { ...prior, firstReleaseDate: "2001" })).toBe(false);
    expect(
      sameLibraryMetadataReview(prior, {
        ...prior,
        fields: { ...prior.fields, firstReleaseDate: { ...dateField, sourceId: "changed" } },
      })
    ).toBe(false);
    const request = { expectedRevision: revision, changes: { firstReleaseDate: "2001-02" } };
    const ack = { ...prior, revision: nextRevision };
    expect(isMatchingLibraryMetadataAcknowledgment(ack, "album", albumId, request, prior)).toBe(
      true
    );
    for (const patch of [
      { locked: false },
      { sourceProvider: "musicbrainz" },
      { stale: true },
      { value: "2001" },
    ]) {
      expect(
        isMatchingLibraryMetadataAcknowledgment(
          { ...ack, fields: { ...ack.fields, firstReleaseDate: { ...dateField, ...patch } } },
          "album",
          albumId,
          request,
          prior
        )
      ).toBe(false);
    }
    expect(
      isMatchingLibraryMetadataAcknowledgment(
        { ...ack, year: 2002 },
        "album",
        albumId,
        request,
        prior
      )
    ).toBe(false);
    const titleRequest = { expectedRevision: revision, changes: { title: "Renamed" } };
    const titleAck = {
      ...ack,
      title: "Renamed",
      fields: { ...ack.fields, title: { ...field("Renamed", true), field: "title" } },
    };
    expect(
      isMatchingLibraryMetadataAcknowledgment(titleAck, "album", albumId, titleRequest, prior)
    ).toBe(true);
    expect(
      isMatchingLibraryMetadataAcknowledgment(
        { ...titleAck, firstReleaseDate: null },
        "album",
        albumId,
        titleRequest,
        prior
      )
    ).toBe(false);
    const unlocked = {
      ...ack,
      fields: { ...ack.fields, firstReleaseDate: { ...dateField, locked: false } },
    };
    expect(
      isMatchingLibraryMetadataUnlockAcknowledgment(
        unlocked,
        "album",
        albumId,
        prior,
        "firstReleaseDate"
      )
    ).toBe(true);
    expect(
      isMatchingLibraryMetadataUnlockAcknowledgment(
        {
          ...unlocked,
          fields: {
            ...unlocked.fields,
            firstReleaseDate: { ...unlocked.fields.firstReleaseDate, sourceId: "changed" },
          },
        },
        "album",
        albumId,
        prior,
        "firstReleaseDate"
      )
    ).toBe(false);
    expect(
      isMatchingLibraryMetadataUnlockAcknowledgment(
        acknowledged(),
        "movie",
        "movie-1",
        snapshot,
        "firstReleaseDate"
      )
    ).toBe(false);
  });
});

function field<T>(value: T, locked = false) {
  return {
    field: "metadata",
    value,
    sourceProvider: locked ? "manual" : "tmdb",
    sourceId: "source-17",
    fetchedAt: "2026-10-01T10:00:00.000Z",
    confidence: 0.92,
    locked,
    stale: false,
  };
}

const snapshot: LibraryMetadataSnapshot = {
  identityId: "movie-1",
  domain: "movie",
  title: "Arrival",
  year: 2016,
  revision,
  fields: { title: field("Arrival"), year: field(2016) },
};

const bookSnapshot: LibraryMetadataSnapshot = {
  identityId: "work-1",
  domain: "book",
  title: "A Wizard of Earthsea",
  year: 0,
  revision,
  fields: {
    title: { ...field("A Wizard of Earthsea"), field: "title" },
    year: { ...field(0), field: "firstPublishedYear" },
  },
};

function acknowledged(
  patch: Partial<Extract<LibraryMetadataSnapshot, { domain: "movie" | "series" | "book" }>> = {}
): LibraryMetadataSnapshot {
  return {
    ...snapshot,
    revision: nextRevision,
    fields: {
      title: field("Arrival", true),
      year: field(2016, true),
    },
    ...patch,
    domain: patch.domain ?? "movie",
  };
}

describe("Edit library title and year metadata", () => {
  it("seeds the draft from canonical aggregate values and existing lock state", () => {
    const locked = {
      ...snapshot,
      fields: { title: field("Arrival", true), year: null },
    };
    expect(createLibraryMetadataDraft(locked)).toEqual({
      title: "Arrival",
      year: "2016",
      lockTitle: true,
      lockYear: false,
    });
  });

  it("preserves a legacy Book year zero for title-only edits and validates explicit year changes", () => {
    expect(isLibraryMetadataSnapshot(bookSnapshot, "book", "work-1")).toBe(true);
    expect(
      isLibraryMetadataSnapshot(
        {
          ...bookSnapshot,
          fields: {
            ...bookSnapshot.fields,
            year: { ...bookSnapshot.fields.year!, field: "year" },
          },
        },
        "book",
        "work-1"
      )
    ).toBe(false);
    expect(
      isLibraryMetadataSnapshot(
        {
          ...snapshot,
          fields: { ...snapshot.fields, year: { ...snapshot.fields.year!, field: "year" } },
        },
        "movie",
        "movie-1"
      )
    ).toBe(true);
    expect(createLibraryMetadataDraft(bookSnapshot)).toEqual({
      title: "A Wizard of Earthsea",
      year: "0",
      lockTitle: false,
      lockYear: false,
    });

    expect(
      buildSaveLibraryMetadataRequest(bookSnapshot, {
        title: "The Wizard of Earthsea",
        year: "0",
        lockTitle: false,
        lockYear: false,
      })
    ).toEqual({ expectedRevision: revision, changes: { title: "The Wizard of Earthsea" } });

    expect(
      buildSaveLibraryMetadataRequest(bookSnapshot, {
        title: bookSnapshot.title,
        year: "1",
        lockTitle: false,
        lockYear: false,
      })
    ).toEqual({ expectedRevision: revision, changes: { year: 1 } });
    expect(
      buildSaveLibraryMetadataRequest(bookSnapshot, {
        title: bookSnapshot.title,
        year: "",
        lockTitle: false,
        lockYear: false,
      })
    ).toEqual({ expectedRevision: revision, changes: { year: null } });
    const unsetYearSnapshot: LibraryMetadataSnapshot = {
      ...bookSnapshot,
      year: null,
      fields: {
        ...bookSnapshot.fields,
        year: { ...bookSnapshot.fields.year!, value: null },
      },
    };
    expect(() =>
      buildSaveLibraryMetadataRequest(unsetYearSnapshot, {
        title: bookSnapshot.title,
        year: "0",
        lockTitle: false,
        lockYear: false,
      })
    ).toThrow();
    expect(() =>
      buildSaveLibraryMetadataRequest(bookSnapshot, {
        title: bookSnapshot.title,
        year: "0 ",
        lockTitle: false,
        lockYear: false,
      })
    ).toThrow();
  });

  it("sends only changed values plus an explicit lock of an unchanged field", () => {
    const draft: LibraryMetadataDraft = {
      title: " Arrival ",
      year: "2017",
      lockTitle: true,
      lockYear: false,
    };
    expect(buildSaveLibraryMetadataRequest(snapshot, draft)).toEqual({
      expectedRevision: revision,
      changes: { title: "Arrival", year: 2017 },
    });
  });

  it("keeps an explicit blank year as null and sends it with the pinned revision", () => {
    expect(
      buildSaveLibraryMetadataRequest(snapshot, {
        title: "Arrival",
        year: "  ",
        lockTitle: false,
        lockYear: false,
      })
    ).toEqual({ expectedRevision: revision, changes: { year: null } });
  });

  it("does not resend existing locks when unchanged and still saves another changed field", () => {
    const current = {
      ...snapshot,
      fields: { title: field("Arrival", true), year: field(2016) },
    };
    expect(() =>
      buildSaveLibraryMetadataRequest(current, {
        title: "Arrival",
        year: "2016",
        lockTitle: true,
        lockYear: false,
      })
    ).toThrow();
    expect(
      buildSaveLibraryMetadataRequest(current, {
        title: "Arrival",
        year: "2017",
        lockTitle: true,
        lockYear: false,
      })
    ).toEqual({ expectedRevision: revision, changes: { year: 2017 } });
  });

  it("rejects an empty title, an invalid year, and an empty no-op request", () => {
    for (const draft of [
      { title: "  ", year: "2016", lockTitle: false, lockYear: false },
      { title: "Arrival", year: "2016.5", lockTitle: false, lockYear: false },
      { title: "Arrival", year: "10000", lockTitle: false, lockYear: false },
      { title: "Arrival", year: "2016", lockTitle: false, lockYear: false },
    ]) {
      expect(() => buildSaveLibraryMetadataRequest(snapshot, draft)).toThrow();
    }
  });

  it("accepts only an acknowledgment for the right identity with the requested values locked", () => {
    const request = {
      expectedRevision: revision,
      changes: { title: "Arrival 2", year: null },
    };
    const exact = acknowledged({
      title: "Arrival 2",
      year: null,
      fields: { title: field("Arrival 2", true), year: field(null, true) },
    });
    expect(isMatchingLibraryMetadataAcknowledgment(exact, "movie", "movie-1", request)).toBe(true);
    expect(isMatchingLibraryMetadataAcknowledgment(exact, "series", "movie-1", request)).toBe(
      false
    );
    expect(
      isMatchingLibraryMetadataAcknowledgment(
        { ...exact, fields: { ...exact.fields, year: field(null, false) } },
        "movie",
        "movie-1",
        request
      )
    ).toBe(false);
    expect(
      isMatchingLibraryMetadataAcknowledgment(
        {
          ...exact,
          fields: {
            ...exact.fields,
            title: { ...field("Arrival 2", true), sourceProvider: "tmdb" },
          },
        },
        "movie",
        "movie-1",
        request
      )
    ).toBe(false);
    expect(
      isMatchingLibraryMetadataAcknowledgment({ ...exact, revision }, "movie", "movie-1", request)
    ).toBe(false);
  });

  it("validates snapshot identity/revision and verifies unlock acknowledgments preserve value", () => {
    const unlocked = {
      ...snapshot,
      revision: nextRevision,
      fields: { title: field("Arrival", false), year: field(2016) },
    };
    expect(isLibraryMetadataSnapshot(snapshot, "movie", "movie-1")).toBe(true);
    expect(isLibraryMetadataSnapshot({ ...snapshot, revision: "stale" }, "movie", "movie-1")).toBe(
      false
    );
    expect(
      isMatchingLibraryMetadataUnlockAcknowledgment(unlocked, "movie", "movie-1", snapshot, "title")
    ).toBe(true);
    expect(
      isMatchingLibraryMetadataUnlockAcknowledgment(
        { ...unlocked, title: "Changed during unlock" },
        "movie",
        "movie-1",
        snapshot,
        "title"
      )
    ).toBe(false);
  });

  it("requires reload after conflict or missing identity but keeps recoverable server errors honest", () => {
    expect(libraryMetadataRecoveryState(409)).toBe("reload");
    expect(libraryMetadataRecoveryState(404)).toBe("reload");
    expect(libraryMetadataRecoveryState(400)).toBe("ready");
    expect(libraryMetadataRecoveryState(503)).toBe("ready");
    expect(libraryMetadataRecoveryState(undefined)).toBe("ready");
  });

  it("invalidates paged library variants and exact related queries without crossing keys", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } },
    });

    for (const [domain, plural, detail, identityId, recent] of [
      ["movie", "movies", "movie", "movie-1", "recent-movies"],
      ["series", "series", "series", "series-1", "recent-series"],
    ] as const) {
      const pagedDefault = [plural, "list", ""];
      const pagedSearch = [plural, "list", "q=arrival&sort=year"];
      const targetKeys = [
        [detail, identityId],
        [plural, "overview"],
        pagedDefault,
        pagedSearch,
        ["home", recent],
      ];
      const unrelatedKeys = [
        [detail, `${identityId}-other`],
        [plural, "different-view"],
        ["home", `${recent}-other`],
      ];

      for (const queryKey of [...targetKeys, ...unrelatedKeys]) {
        queryClient.setQueryData(queryKey, { retained: true });
      }
      await Promise.all(
        libraryMetadataRefreshTargets(domain, identityId).map(({ queryKey, exact }) =>
          queryClient.invalidateQueries({ queryKey, exact, refetchType: "none" })
        )
      );

      for (const queryKey of targetKeys) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
      }
      for (const queryKey of unrelatedKeys) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
      }
      queryClient.clear();
    }
  });

  it("refreshes Book Work, list, wanted and Activity consumers after a Work metadata edit", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } },
    });
    const targetKeys = [
      ["books", "work", "work-1"],
      ["books", "authors"],
      ["books", "wanted"],
      ["wanted", "all"],
      ["activity", "active", "book=work-1"],
      ["activity", "active", "movie=movie-1"],
      ["activity-detail", "book-job-1"],
      ["activity-detail", "movie-job-1"],
    ];
    const unrelatedKeys = [
      ["books", "work", "work-2"],
      ["movie", "movie-1"],
    ];
    for (const queryKey of [...targetKeys, ...unrelatedKeys]) {
      queryClient.setQueryData(queryKey, { retained: true });
    }

    await Promise.all(
      libraryMetadataRefreshTargets("book", "work-1").map(({ queryKey, exact }) =>
        queryClient.invalidateQueries({ queryKey, exact, refetchType: "none" })
      )
    );

    for (const queryKey of targetKeys) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    for (const queryKey of unrelatedKeys) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
    queryClient.clear();
  });
});
