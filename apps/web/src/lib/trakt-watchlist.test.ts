import { describe, expect, it } from "vitest";
import {
  readTraktWatchlist,
  readTraktWatchlistPreview,
  traktWatchlistRequest,
  isTraktWatchlistSaved,
  wantedTraktSource,
} from "./trakt-watchlist.js";
const id = "11111111-1111-4111-8111-111111111111",
  next = "22222222-2222-4222-8222-222222222222",
  token = "33333333-3333-4333-8333-333333333333";
const base = {
  revision: id,
  incomingEnabled: true,
  outgoingEnabled: false,
  enabledAt: "2026-11-16T12:00:00Z",
  updatedAt: "2026-11-16T12:00:00Z",
  movieSourceId: next,
  seriesSourceId: token,
};
describe("explicit Trakt watchlist policy", () => {
  it("accepts bounded public receipts without exposing private account or token fields", () => {
    expect(readTraktWatchlist({ ...base, operations: [], incomplete: false })).not.toBeNull();
    expect(
      readTraktWatchlist({ ...base, operations: [], incomplete: false, accountUuid: "private" })
    ).toBeNull();
    expect(
      readTraktWatchlist({ ...base, revision: null, operations: [], incomplete: false })
    ).toBeNull();
  });
  it("requires current actor-bound account preview metadata and expiration before enabling", () => {
    const view = {
      ...base,
      previewToken: token,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
      accountChanged: true,
    };
    expect(readTraktWatchlistPreview(view, id)?.accountChanged).toBe(true);
    expect(readTraktWatchlistPreview(view, next)).toBeNull();
    expect(
      readTraktWatchlistPreview({ ...view, expiresAt: "2000-01-01T00:00:00Z" }, id)
    ).toBeNull();
    expect(
      traktWatchlistRequest(base, { incomingEnabled: true, outgoingEnabled: true }, null)
    ).toBeNull();
    expect(
      traktWatchlistRequest(base, { incomingEnabled: true, outgoingEnabled: true }, token)
        ?.previewToken
    ).toBe(token);
  });
  it("can stop an existing policy without an account token, even if an older review exists", () => {
    const request = traktWatchlistRequest(
      base,
      { incomingEnabled: false, outgoingEnabled: false },
      token
    );
    expect(request).toEqual({
      expectedRevision: id,
      incomingEnabled: false,
      outgoingEnabled: false,
    });
    expect(request).not.toHaveProperty("previewToken");
    expect(
      traktWatchlistRequest(
        { ...base, revision: null },
        { incomingEnabled: false, outgoingEnabled: false },
        null
      )
    ).toBeNull();
  });
  it("accepts only a changed revision and exactly acknowledged direction flags", () => {
    expect(
      isTraktWatchlistSaved({ ...base, revision: next, incomingEnabled: false }, id, {
        incomingEnabled: false,
        outgoingEnabled: false,
      })
    ).toBe(true);
    expect(isTraktWatchlistSaved(base, id, { incomingEnabled: true, outgoingEnabled: false })).toBe(
      false
    );
    expect(
      isTraktWatchlistSaved({ ...base, revision: next }, id, {
        incomingEnabled: false,
        outgoingEnabled: false,
      })
    ).toBe(false);
  });
  it("projects only a validated historical Trakt source, without guessing from URLs or provider names", () => {
    expect(wantedTraktSource([{ kind: "trakt-watchlist", sourceId: next }])?.sourceId).toBe(next);
    expect(wantedTraktSource([{ kind: "trakt-watchlist", sourceId: "../../admin" }])).toBeNull();
    expect(
      wantedTraktSource([{ kind: "url", sourceId: next, url: "https://trakt.tv" }])
    ).toBeNull();
    expect(wantedTraktSource(undefined)).toBeNull();
  });
});
