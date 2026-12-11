import { describe, expect, it } from "vitest";
import {
  currentMusicAssignmentPayload,
  musicAssignmentPayload,
  musicInventoryPath,
  musicSelection,
  parseMusicAssignmentAck,
  parseMusicAssignmentReview,
  parseMusicInventory,
  parseMusicTargetPage,
  type MusicAssignmentReview,
} from "./music-file-assignments.js";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const albumId = id(1),
  fileId = id(2),
  editionId = id(3);
const target = (n: number) => ({
  id: id(n),
  title: `Track ${n}`,
  discNumber: 1,
  trackNumber: n,
  available: true,
});
const view = (): MusicAssignmentReview => ({
  albumId,
  editionId,
  fileAssetId: fileId,
  fileName: "track.flac",
  missing: false,
  revision: "a".repeat(64),
  currentTargetIds: [id(4)],
  truncated: false,
  blockedReason: null,
  targets: [target(4), target(5)],
  access: { canEdit: true, reason: null },
});
describe("Music file assignment evidence", () => {
  it("renders bounded 501 current IDs as truncated read-only evidence", () => {
    const raw = {
      ...view(),
      truncated: true,
      currentTargetIds: Array.from({ length: 501 }, (_, n) => id(n + 100)),
      targets: [],
    };
    expect(parseMusicAssignmentReview(raw, albumId, fileId).currentTargetIds).toHaveLength(501);
    expect(() => musicAssignmentPayload(raw, [])).toThrow();
    expect(() =>
      parseMusicAssignmentReview({ ...raw, truncated: false }, albumId, fileId)
    ).toThrow();
    expect(() =>
      parseMusicAssignmentReview(
        { ...raw, currentTargetIds: [...raw.currentTargetIds, id(999)] },
        albumId,
        fileId
      )
    ).toThrow();
  });
  it("encodes numeric inventory sort and explicit paging", () => {
    expect(musicInventoryPath(albumId, 2, "size-desc")).toContain(
      "page=2&pageSize=100&sort=size-desc"
    );
    expect(() => musicInventoryPath(albumId, 0, "path")).toThrow();
  });
  it("retains up to 500 staged targets independently of visible pages", () => {
    const ids = Array.from({ length: 500 }, (_, n) => id(n + 10));
    expect(musicSelection(ids)).toHaveLength(500);
    expect(() => musicSelection([...ids, id(999)])).toThrow();
    expect(() => musicSelection([id(4), id(4)])).toThrow();
  });
  it("requires exact bounded inventory evidence", () => {
    const inventory = {
      albumId,
      page: 1,
      pageSize: 100,
      totalFiles: 1,
      hasMore: false,
      access: view().access,
      files: [
        {
          fileAssetId: fileId,
          fileName: "track.flac",
          sizeBytes: 900,
          missing: false,
          detached: true,
        },
      ],
    };
    expect(parseMusicInventory(inventory, albumId, 1).files[0]?.sizeBytes).toBe(900);
    for (const change of [
      { albumId: id(99) },
      { page: 2 },
      { totalFiles: 2 },
      { hasMore: true },
      { files: [{ ...inventory.files[0], fileName: "C:\\secret.flac" }] },
      { files: [{ ...inventory.files[0], sizeBytes: Number.MAX_SAFE_INTEGER + 1 }] },
    ])
      expect(() => parseMusicInventory({ ...inventory, ...change }, albumId, 1)).toThrow();
  });
  it("accepts 512-track catalog pages without requiring all targets", () => {
    const page = {
      albumId,
      editionId,
      fileAssetId: fileId,
      page: 6,
      pageSize: 100,
      totalTargets: 512,
      hasMore: false,
      access: view().access,
      targets: Array.from({ length: 12 }, (_, n) => target(n + 501)),
    };
    expect(parseMusicTargetPage(page, view(), 6).targets).toHaveLength(12);
    expect(() => parseMusicTargetPage({ ...page, editionId: id(99) }, view(), 6)).toThrow();
    expect(() =>
      parseMusicTargetPage({ ...page, targets: [target(1), target(1)] }, view(), 6)
    ).toThrow();
  });
  it("rejects missing current labels, duplicate targets and raw unexpected fields", () => {
    for (const change of [
      { targets: [] },
      { targets: [target(4), target(4)] },
      { path: "/private/path" },
      { fileName: "../file" },
      { targets: [{ ...target(4), title: "a".repeat(513) }] },
    ])
      expect(() => parseMusicAssignmentReview({ ...view(), ...change }, albumId, fileId)).toThrow();
  });
  it("uses selection mode for detach and reattach", () => {
    expect(musicAssignmentPayload(view(), [])).toEqual({
      reviewMode: "selection",
      revision: "a".repeat(64),
      targetIds: [],
    });
    expect(musicAssignmentPayload({ ...view(), currentTargetIds: [] }, [id(5)]).targetIds).toEqual([
      id(5),
    ]);
  });
  it.each(["missing", "truncated", "denied", "occupied", "blocked"])(
    "refuses %s evidence",
    (kind) => {
      const v = view();
      if (kind === "missing") v.missing = true;
      if (kind === "truncated") v.truncated = true;
      if (kind === "denied") v.access.canEdit = false;
      if (kind === "occupied") v.targets[1]!.available = false;
      if (kind === "blocked") v.blockedReason = "Pending import";
      expect(() => musicAssignmentPayload(v, [id(5)])).toThrow();
    }
  );
  it("rejects unchanged, foreign and stale selection", () => {
    expect(() => musicAssignmentPayload(view(), [id(4)])).toThrow();
    expect(() => musicAssignmentPayload(view(), [id(99)])).toThrow();
    expect(() =>
      currentMusicAssignmentPayload(view(), { ...view(), revision: "b".repeat(64) }, [])
    ).toThrow();
    expect(() =>
      currentMusicAssignmentPayload(
        view(),
        { ...view(), access: { canEdit: false, reason: "Observe" } },
        []
      )
    ).toThrow();
  });
  it("verifies acknowledgement exact scope, selected IDs and untouched bytes", () => {
    const ack = { ...view(), currentTargetIds: [], mediaBytesMutated: false };
    expect(parseMusicAssignmentAck(ack, view(), []).currentTargetIds).toEqual([]);
    for (const change of [
      { editionId: id(99) },
      { currentTargetIds: [id(4)] },
      { mediaBytesMutated: true },
      { unexpected: true },
    ])
      expect(() => parseMusicAssignmentAck({ ...ack, ...change }, view(), [])).toThrow();
  });
});
