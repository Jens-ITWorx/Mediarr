import { describe, expect, it } from "vitest";
import {
  currentMusicRecoveryReview, musicRecoveryFailure, musicRecoveryPath, musicRecoveryPayload,
  musicRecoveryReview, musicTransferId, parseMusicRecoveryAcknowledgement, parseMusicRecoveryPage,
  type MusicRecoveryPage,
} from "./music-import-recovery.js";

const transferId = "11111111-1111-4111-8111-111111111111";
const albumId = "22222222-2222-4222-8222-222222222222";
const planId = "33333333-3333-4333-8333-333333333333";
const page: MusicRecoveryPage = {
  transferId, albumId, state: "needs_review", access: { allowed: true, reason: null },
  plans: [{ planId, revision: "a".repeat(64), status: "pending", journalStatus: "completed",
    trackTitle: "First track", discNumber: 1, trackNumber: 1, fileName: "01 First track.flac",
    createdAt: "2026-10-10T10:00:00.000Z", completedAt: null, recoverable: true, blockedReason: null }],
  page: { offset: 0, limit: 25, total: 1, hasMore: false },
};
const review = musicRecoveryReview(page, page.plans[0]!);
const acknowledgement = { transferId, planId, status: "completed", trackId: albumId, fileAssetId: albumId,
  fileName: page.plans[0]!.fileName, remainingPending: 2, transferState: "needs_review" };
const clone = () => structuredClone(page);

describe("Music import recovery contracts", () => {
  it("validates opaque IDs and bounded page queries", () => {
    expect(musicTransferId(`soulseek:${transferId}`)).toBe(transferId);
    for (const id of ["soulseek:../x", `job:${transferId}`, `soulseek:${transferId}/x`, "soulseek:"])
      expect(musicTransferId(id)).toBeNull();
    expect(musicRecoveryPath(transferId, 25)).toBe(`/music/transfers/${transferId}/import-fulfillments?offset=25&limit=25`);
    for (const offset of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => musicRecoveryPath(transferId, offset)).toThrow();
  });
  it("accepts pending, completed, empty and read-only legacy evidence", () => {
    expect(parseMusicRecoveryPage(page, transferId, 0)).toEqual(page);
    const completed = clone();
    Object.assign(completed.plans[0]!, { status: "completed", revision: null, recoverable: false, completedAt: "2026-10-10T11:00:00Z" });
    expect(parseMusicRecoveryPage(completed, transferId, 0).plans[0]!.status).toBe("completed");
    const legacy = clone();
    Object.assign(legacy.plans[0]!, { revision: null, recoverable: false, journalStatus: "invalidated", blockedReason: "Legacy evidence requires review." });
    legacy.access = { allowed: false, reason: "Observe mode" };
    expect(parseMusicRecoveryPage(legacy, transferId, 0).access.allowed).toBe(false);
    expect(parseMusicRecoveryPage({ ...page, plans: [], page: { ...page.page, total: 0 } }, transferId, 0).plans).toEqual([]);
  });
  it.each([
    ["revision", "x".repeat(64)], ["planId", "not-a-uuid"], ["trackTitle", "x".repeat(4097)],
    ["fileName", "C:\\private\\file.flac"], ["fileName", "/private/file.flac"], ["fileName", ".."],
    ["fileName", "bad\u0000.flac"], ["discNumber", 0], ["trackNumber", 1.5], ["createdAt", "yesterday"],
    ["blockedReason", "x".repeat(2049)], ["status", "unknown"], ["recoverable", "true"],
    ["revision", null], ["journalStatus", "executing"], ["payload", "secret"],
  ])("rejects malformed row %s = %s", (key, value) => {
    const bad = clone();
    Object.assign(bad.plans[0]!, { [key]: value });
    expect(() => parseMusicRecoveryPage(bad, transferId, 0)).toThrow(/invalid/);
  });
  it("rejects mismatched scope, page, duplicates, truncation and oversized arrays", () => {
    expect(() => parseMusicRecoveryPage(page, albumId, 0)).toThrow();
    expect(() => parseMusicRecoveryPage(page, transferId, 25)).toThrow();
    for (const bad of [
      { ...page, candidate: {} }, { ...page, access: { allowed: "true", reason: null } },
      { ...page, plans: [page.plans[0], page.plans[0]], page: { ...page.page, total: 2 } },
      { ...page, page: { ...page.page, total: 2, hasMore: true } },
      { ...page, page: { ...page.page, hasMore: true } },
      { ...page, plans: Array(26).fill(page.plans[0]) },
    ]) expect(() => parseMusicRecoveryPage(bad, transferId, 0)).toThrow();
  });
  it("requires explicit confirmation, fresh revision, page and access before submitting", () => {
    expect(musicRecoveryPayload(review, page, true)).toEqual({ expectedRevision: "a".repeat(64) });
    expect(() => musicRecoveryPayload(review, page, false)).toThrow();
    for (const modify of [
      (p: MusicRecoveryPage) => { p.plans[0]!.revision = "b".repeat(64); },
      (p: MusicRecoveryPage) => { p.plans[0]!.fileName = "changed.flac"; },
      (p: MusicRecoveryPage) => { p.access.allowed = false; },
      (p: MusicRecoveryPage) => { p.state = "imported"; },
      (p: MusicRecoveryPage) => { p.albumId = transferId; },
      (p: MusicRecoveryPage) => { p.page.offset = 25; },
      (p: MusicRecoveryPage) => { p.plans = []; },
    ]) { const changed = clone(); modify(changed); expect(() => musicRecoveryPayload(review, changed, true)).toThrow(); }
    expect(currentMusicRecoveryReview(review, structuredClone(page))).toBe(true);
  });
  it("validates acknowledgement identity without claiming that the transfer finished", () => {
    expect(parseMusicRecoveryAcknowledgement(acknowledgement, review).transferState).toBe("needs_review");
    for (const patch of [
      { transferId: albumId }, { planId: albumId }, { status: "imported" }, { trackId: "unknown" },
      { fileAssetId: null }, { fileName: "other.flac" }, { remainingPending: -1 }, { remainingPending: 0.5 },
      { transferState: "imported" }, { transferState: "completed" },
      { transferState: "x".repeat(65) }, { payload: "private" },
    ]) expect(() => parseMusicRecoveryAcknowledgement({ ...acknowledgement, ...patch }, review)).toThrow();
  });
  it.each([401, 403, 409, 503, undefined])("provides safe actionable error copy for %s", (status) => {
    expect(musicRecoveryFailure(status)).toMatch(/session|access|evidence|unavailable|confirmed/);
  });
});
