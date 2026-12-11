import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canApplyArtwork,
  canReviewArtworkCandidate,
  canSelectArtworkCandidate,
  parseArtworkCandidates,
  parseArtworkSelection,
  parseArtworkSelectionAck,
  parseArtworkObserve,
  postArtworkSelection,
  withArtworkSingleFlight,
} from "./artwork-selection.js";

afterEach(() => vi.unstubAllGlobals());

const target = { domain: "movie" as const, id: "movie-1", parentId: null, title: "Arrival" };
const selection = {
  target,
  kind: "poster" as const,
  sourceRevision: "a".repeat(64),
  current: { url: `/api/v1/artwork/poster/movie-1?v=${"c".repeat(64)}`, locked: false },
};
const candidate = {
  id: "candidate-1",
  provider: "tmdb" as const,
  kind: "poster" as const,
  previewUrl: "/api/v1/artwork/search/00000000-0000-4000-8000-000000000001",
  reviewToken: "00000000-0000-4000-8000-000000000002",
  selected: false,
  width: 1000,
  height: 1500,
  language: null,
};

describe("artwork selection contract", () => {
  it("rejects domain-inconsistent parent identity and an unversioned apply acknowledgement", () => {
    const request = { domain: "movie" as const, id: target.id, kind: "poster" as const };
    expect(() =>
      parseArtworkSelection(
        { ...selection, target: { ...target, parentId: candidate.reviewToken } },
        request
      )
    ).toThrow();
    expect(() =>
      parseArtworkSelection(
        {
          ...selection,
          target: { ...target, domain: "audiobook" },
          current: { url: null, locked: false },
        },
        { ...request, domain: "audiobook" }
      )
    ).toThrow();
    expect(() =>
      parseArtworkSelectionAck(
        {
          target,
          kind: "poster",
          sourceRevision: "b".repeat(64),
          artworkUrl: `/api/v1/artwork/poster/${target.id}`,
          locked: true,
          selection: { id: candidate.id, provider: "tmdb" },
        },
        request
      )
    ).toThrow();
  });
  it("does not treat another successful HTTP status as a confirmed synchronous apply", async () => {
    const body = {
      reviewToken: candidate.reviewToken,
      expectedSourceRevision: selection.sourceRevision,
    };
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          target,
          kind: "poster",
          sourceRevision: "b".repeat(64),
          artworkUrl: `/api/v1/artwork/poster/movie-1?v=${"c".repeat(64)}`,
          locked: true,
          selection: { id: candidate.id, provider: candidate.provider },
        }),
        { status: 201 }
      )
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(
      postArtworkSelection({ domain: "movie", id: target.id, kind: "poster" }, body)
    ).rejects.toThrow("HTTP 201");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[0]).toBe("/api/v1/artwork/movie/movie-1/selection?kind=poster");
  });
  it("binds selection and candidate payloads to the exact requested identity and kind", () => {
    expect(
      parseArtworkSelection(selection, { domain: "movie", id: "movie-1", kind: "poster" })
    ).toEqual(selection);
    expect(() =>
      parseArtworkSelection(selection, { domain: "movie", id: "movie-2", kind: "poster" })
    ).toThrow();
    expect(() =>
      parseArtworkCandidates(
        { ...selection, candidates: [{ ...candidate, kind: "backdrop" }] },
        { domain: "movie", id: "movie-1", kind: "poster" }
      )
    ).toThrow();
    expect(
      parseArtworkCandidates(
        { ...selection, candidates: [candidate] },
        { domain: "movie", id: "movie-1", kind: "poster" }
      ).candidates
    ).toEqual([candidate]);
  });

  it.each([
    "https://provider.example/image.jpg",
    "//provider.example/image.jpg",
    "/api/v1/artwork/poster/other?v=1",
    "/api/v1/artwork/poster/movie-1?v=1",
    "/api/v1/artwork/search/00000000-0000-4000-8000-000000000001",
  ])("rejects non-local or foreign-target current artwork URL %s", (url) => {
    expect(() =>
      parseArtworkSelection(
        { ...selection, current: { url, locked: false } },
        { domain: "movie", id: "movie-1", kind: "poster" }
      )
    ).toThrow();
  });

  it("rejects an acknowledgement unless it exactly confirms the reviewed target and locked image", () => {
    const ack = {
      target,
      kind: "poster",
      sourceRevision: "b".repeat(64),
      artworkUrl: `/api/v1/artwork/poster/movie-1?v=${"b".repeat(64)}`,
      locked: true,
      selection: { id: "candidate-1", provider: "tmdb" },
    };
    expect(
      parseArtworkSelectionAck(ack, { domain: "movie", id: "movie-1", kind: "poster" })
    ).toEqual(ack);
    expect(() =>
      parseArtworkSelectionAck(
        { ...ack, target: { ...target, id: "movie-2" } },
        {
          domain: "movie",
          id: "movie-1",
          kind: "poster",
        }
      )
    ).toThrow();
    expect(() =>
      parseArtworkSelectionAck(
        { ...ack, locked: false },
        { domain: "movie", id: "movie-1", kind: "poster" }
      )
    ).toThrow();
    expect(() =>
      parseArtworkSelectionAck(
        { ...ack, artworkUrl: "https://provider.example/image.jpg" },
        {
          domain: "movie",
          id: "movie-1",
          kind: "poster",
        }
      )
    ).toThrow();
  });

  it("parses Observe strictly and enables writes only for a fresh admin outside Observe", () => {
    expect(parseArtworkObserve({ observe: false })).toBe(false);
    expect(parseArtworkObserve({ observe: true })).toBe(true);
    expect(parseArtworkObserve({ observe: false, since: null, takeoverMode: "unmanaged" })).toBe(
      false
    );
    expect(
      parseArtworkObserve({
        observe: true,
        since: "2026-10-18T07:00:00.000Z",
        takeoverMode: "observe",
      })
    ).toBe(true);
    expect(() => parseArtworkObserve({ observe: "false" })).toThrow();
    expect(() => parseArtworkObserve({ observe: false, extra: true })).toThrow();
    const base = {
      sessionReady: true,
      actorId: "00000000-0000-4000-8000-000000000003",
      role: "admin",
      observeReady: true,
      observe: false,
      fetching: false,
      online: true,
      sourceUnchanged: true,
    };
    expect(canApplyArtwork(base)).toBe(true);
    for (const patch of [
      { sessionReady: false },
      { actorId: null },
      { role: "user" },
      { observeReady: false },
      { observe: true },
      { fetching: true },
      { online: false },
      { sourceUnchanged: false },
    ])
      expect(canApplyArtwork({ ...base, ...patch })).toBe(false);
  });

  it("makes the provider-bound candidate a no-op and requires explicit locked replacement", () => {
    expect(canSelectArtworkCandidate(candidate)).toBe(true);
    expect(canReviewArtworkCandidate(candidate, true, false)).toBe(false);
    expect(canReviewArtworkCandidate(candidate, true, true)).toBe(true);
    expect(canReviewArtworkCandidate({ ...candidate, selected: true }, false, false)).toBe(false);
  });

  it("accepts legacy artwork URLs and versions independent of source revision", () => {
    expect(
      parseArtworkSelection(
        { ...selection, current: { url: "/api/v1/artwork/poster/movie-1", locked: false } },
        { domain: "movie", id: "movie-1", kind: "poster" }
      ).current.url
    ).toBe("/api/v1/artwork/poster/movie-1");
    expect(
      parseArtworkSelection(selection, { domain: "movie", id: "movie-1", kind: "poster" }).current
        .url
    ).toContain(`v=${"c".repeat(64)}`);
  });

  it("allows only one in-flight write for the same artwork slot", async () => {
    const ack = {
      target,
      kind: "poster" as const,
      sourceRevision: "b".repeat(64),
      artworkUrl: `/api/v1/artwork/poster/movie-1?v=${"c".repeat(64)}`,
      locked: true as const,
      selection: { id: "candidate-1", provider: "tmdb" as const },
    };
    let release!: () => void;
    const first = withArtworkSingleFlight({ domain: "movie", id: "movie-1", kind: "poster" }, () =>
      new Promise<void>((resolve) => (release = resolve)).then(() => ack)
    );
    await expect(
      withArtworkSingleFlight({ domain: "movie", id: "movie-1", kind: "poster" }, async () => ack)
    ).rejects.toThrow("already in progress");
    release();
    await expect(first).resolves.toEqual(ack);
  });
});
