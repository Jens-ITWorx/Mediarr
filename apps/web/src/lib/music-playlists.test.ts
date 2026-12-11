import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readMusicPlaylistPreview,
  readMusicPlaylistStatus,
  readMusicPlaylists,
  readPlexMusicAccount,
  musicPlaylistBusy,
  musicPlaylistUncertain,
  type MusicPlaylistRequest,
} from "./music-playlists.js";
import { fetchMusicPlaylistM3u } from "./music-playlist-download.js";
import { ApiRequestError } from "./api.js";
const a = "11111111-1111-4111-8111-111111111111",
  b = "22222222-2222-4222-8222-222222222222",
  c = "33333333-3333-4333-8333-333333333333",
  d = "44444444-4444-4444-8444-444444444444";
const request: MusicPlaylistRequest = {
  template: "recent",
  scope: { kind: "library" },
  limit: 100,
  days: 30,
  autoEnabled: false,
};
const value = () => ({
  status: "ready",
  previewToken: b,
  expiresAt: new Date(Date.now() + 600000).toISOString(),
  playlistId: a,
  title: "Recent",
  rule: { template: "recent", scope: { kind: "library" }, limit: 100, days: 30 },
  autoEnabled: false,
  action: "create",
  reasonCodes: [],
  selection: {
    trackCount: 1,
    matchedTracks: 1,
    unknownTracks: 0,
    capped: false,
    complete: true,
    totalSizeBytes: 100,
    observedAtRange: { oldest: null, newest: null },
  },
  tracks: [{ trackId: b, albumId: c, editionId: d, title: "A track" }],
  currentTrackCount: 0,
});
afterEach(() => vi.unstubAllGlobals());
describe("reviewed managed music playlists", () => {
  it("accepts only the exact reviewed rule and target with a current private token", () => {
    expect(readMusicPlaylistPreview(value(), request)?.playlistId).toBe(a);
    expect(
      readMusicPlaylistPreview(value(), { ...request, scope: { kind: "artist", artistId: c } })
    ).toBeNull();
    expect(readMusicPlaylistPreview(value(), { ...request, playlistId: d })).toBeNull();
    expect(
      readMusicPlaylistPreview({ ...value(), expiresAt: "2000-01-01T00:00:00Z" }, request)
    ).toBeNull();
    expect(readMusicPlaylistPreview({ ...value(), autoEnabled: true }, request)).toBeNull();
  });
  it("does not promote unknown counters, partial selection or extra private path fields into a ready review", () => {
    expect(
      readMusicPlaylistPreview(
        { ...value(), selection: { ...value().selection, unknownTracks: 1 } },
        request
      )
    ).toBeNull();
    expect(
      readMusicPlaylistPreview(
        { ...value(), selection: { ...value().selection, complete: false } },
        request
      )
    ).toBeNull();
    expect(
      readMusicPlaylistPreview(
        { ...value(), tracks: [{ ...value().tracks[0], serverPath: "/private/music" }] },
        request
      )
    ).toBeNull();
    expect(
      readMusicPlaylistPreview(
        {
          ...value(),
          status: "held",
          previewToken: null,
          expiresAt: null,
          reasonCodes: ["play-count-coverage-incomplete"],
          selection: { ...value().selection, complete: false, unknownTracks: 1 },
        },
        request
      )?.status
    ).toBe("held");
  });
  it("retains exact status identity and distinguishes busy, uncertain and retired", () => {
    const base = {
      id: a,
      integrationId: b,
      title: "List",
      template: "recent",
      status: "ready",
      revision: c,
      autoEnabled: true,
      policyRevision: d,
      operation: null,
    };
    expect(readMusicPlaylistStatus(base, a, b)).not.toBeNull();
    expect(readMusicPlaylistStatus(base, c, b)).toBeNull();
    expect(readMusicPlaylistStatus(base, a, c)).toBeNull();
    expect(readMusicPlaylistStatus({ ...base, revision: "a".repeat(64) }, a, b)).toBeNull();
    expect(
      musicPlaylistBusy({ ...base, status: "queued" } as NonNullable<
        ReturnType<typeof readMusicPlaylistStatus>
      >)
    ).toBe(true);
    expect(
      musicPlaylistUncertain({ ...base, status: "uncertain" } as NonNullable<
        ReturnType<typeof readMusicPlaylistStatus>
      >)
    ).toBe(true);
    expect(
      musicPlaylistBusy({ ...base, status: "retired" } as NonNullable<
        ReturnType<typeof readMusicPlaylistStatus>
      >)
    ).toBe(false);
    const { integrationId: _, operation: __, ...row } = base;
    void _;
    void __;
    expect(
      readMusicPlaylists({
        playlists: [{ ...row, updatedAt: "2026-11-16T12:00:00Z" }],
        incomplete: false,
      })?.playlists
    ).toHaveLength(1);
  });
  it("requires a settings revision and explicit numeric Plex account instead of a display name", () => {
    expect(readPlexMusicAccount({ revision: "a".repeat(64), accountId: "123" })?.accountId).toBe(
      "123"
    );
    expect(
      readPlexMusicAccount({ revision: "a".repeat(64), accountId: null })?.accountId
    ).toBeNull();
    expect(readPlexMusicAccount({ revision: "a".repeat(64), accountId: "Alice" })).toBeNull();
    expect(readPlexMusicAccount({ revision: "stale", accountId: "123" })).toBeNull();
  });
  it("downloads an explicit bounded same-origin artifact with no secret in the URL", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("#EXTM3U\n#EXTINF:-1,A track\n/mapped/music/track.flac\n", {
          headers: { "content-type": "audio/x-mpegurl; charset=utf-8" },
        })
    );
    vi.stubGlobal("fetch", fetch);
    const result = await fetchMusicPlaylistM3u(a, b, new AbortController().signal);
    expect(await result.text()).toContain("/mapped/music/track.flac");
    expect(fetch).toHaveBeenCalledWith(
      `/api/v1/integrations/${a}/music-playlists/m3u`,
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        body: JSON.stringify({ previewToken: b }),
      })
    );
    expect(fetch.mock.calls[0]?.[0]).not.toContain(b);
  });
  it("rejects oversized/incorrect artifacts and preserves typed authentication refusals", async () => {
    for (const response of [
      new Response("x".repeat(1048577), { headers: { "content-type": "audio/x-mpegurl" } }),
      new Response("#EXTM3U\n", { headers: { "content-type": "text/html" } }),
    ]) {
      vi.stubGlobal("fetch", async () => response);
      await expect(fetchMusicPlaylistM3u(a, b, new AbortController().signal)).rejects.toThrow();
    }
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            code: "FORBIDDEN",
            message: "Permission changed",
            correlationId: "test",
          }),
          { status: 403 }
        )
    );
    await expect(fetchMusicPlaylistM3u(a, b, new AbortController().signal)).rejects.toBeInstanceOf(
      ApiRequestError
    );
  });
});
