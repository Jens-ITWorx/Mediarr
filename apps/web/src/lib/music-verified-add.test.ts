import { describe, expect, it } from "vitest";
import {
  musicAddRequestIds,
  musicAddRequestPath,
  musicAddStorageKey,
  parseVerifiedMusicAdd,
  parseVerifiedMusicAddList,
} from "./music-verified-add.js";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const pending = {
  version: 1,
  requestId: id,
  artistName: "Verified artist",
  status: "queued",
  currentJobId: other,
  verified: 0,
  total: 1,
  error: null,
  result: null,
};
const applied = {
  ...pending,
  status: "applied",
  verified: 1,
  result: {
    artistId: other,
    created: true,
    albums: [{ albumId: id, mbid: other, status: "added" }],
    trackJobs: 1,
  },
};

describe("verified Music Add progress", () => {
  it("accepts only a bounded distinct server history with verified receipts", () => {
    expect(parseVerifiedMusicAddList({ requests: [pending] })).toEqual([pending]);
    for (const value of [
      { requests: [pending, pending] },
      { requests: new Array(51).fill(pending) },
      { requests: [pending], extra: true },
    ])
      expect(() => parseVerifiedMusicAddList(value)).toThrow();
  });
  it("binds public progress and receipt to the exact durable request", () => {
    expect(parseVerifiedMusicAdd(pending, id)).toEqual(pending);
    expect(parseVerifiedMusicAdd(applied, id)).toEqual(applied);
    expect(() => parseVerifiedMusicAdd(pending, other)).toThrow();
    expect(() => musicAddRequestPath("../private")).toThrow();
    expect(musicAddRequestPath(id, "resume")).toBe(`/music/add-requests/${id}/resume`);
  });
  it.each([
    { ...pending, verified: 2 },
    { ...pending, total: 501 },
    { ...pending, result: applied.result },
    { ...applied, result: null },
    { ...applied, verified: 0 },
    { ...applied, result: { ...applied.result, albums: [] } },
    {
      ...applied,
      total: 2,
      verified: 2,
      result: { ...applied.result, albums: [applied.result.albums[0], applied.result.albums[0]] },
    },
  ])("refuses inconsistent stored progress or success %j", (value) => {
    expect(() => parseVerifiedMusicAdd(value)).toThrow();
  });
  it("retains only bounded canonical IDs without retaining selection or account credentials", () => {
    expect(musicAddRequestIds(JSON.stringify([id, other, id]))).toEqual([id, other]);
    for (const raw of ["{", JSON.stringify(["../private"]), JSON.stringify(new Array(65).fill(id))])
      expect(musicAddRequestIds(raw)).toEqual([]);
    expect(musicAddStorageKey(id)).not.toBe(musicAddStorageKey(other));
    expect(() => musicAddStorageKey("anonymous")).toThrow();
  });
});
