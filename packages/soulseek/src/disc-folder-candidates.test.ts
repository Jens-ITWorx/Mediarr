import { describe, expect, it } from "vitest";
import { addDiscFolderCandidates } from "./disc-folder-candidates.js";
import type { PeerCandidate } from "./types.js";
import type { WantedTrack } from "./matching.js";

const tracks: WantedTrack[] = [1, 2].map((discNumber) => ({ id: `track-${discNumber}`, discNumber, trackNumber: 1, title: `Opening ${discNumber}`, durationSeconds: 60 }));
function candidate(folder: string, username = "peer", name = folder.endsWith("1") ? "01 Opening.flac" : "01 Closing.flac"): PeerCandidate {
  return { id: `${username}-${folder}`, username, folder, online: true, hasFreeUploadSlot: true, uploadSpeed: 1000, queueLength: 1, observedAt: "2026-10-12T01:00:00Z",
    files: [{ filename: `${folder}/${name}`, sizeBytes: 100, extension: "flac" }], totalSizeBytes: 100, audioFileCount: 1 };
}
const pair = () => [candidate("@@/Album/CD1"), candidate("@@/Album/CD2")];

describe("bounded same-peer disc-folder claims", () => {
  it("adds one complete parent claim without mutating original candidates or their filenames", () => {
    const input = pair();
    const before = structuredClone(input);
    const output = addDiscFolderCandidates(input, tracks);
    expect(output).toHaveLength(3);
    expect(output[2]).toMatchObject({ folder: "@@/Album", audioFileCount: 2, totalSizeBytes: 200 });
    expect(output[2]!.files).toEqual(input.flatMap((item) => item.files));
    expect(input).toEqual(before);
    output[2]!.files[0]!.filename = "changed";
    expect(input).toEqual(before);
    expect(addDiscFolderCandidates([...input].reverse(), tracks)[2]!.id).toBe(output[2]!.id);
  });
  it("preserves backslash filenames and explicit disc names while deriving a display parent", () => {
    const input = [candidate("@@\\Album\\Disc 01", "peer", "01 Opening.flac"), candidate("@@\\Album\\Disk 02", "peer", "01 Closing.flac")];
    expect(addDiscFolderCandidates(input, tracks)[2]!.files).toEqual(input.flatMap((item) => item.files));
  });
  it("uses conservative peer availability and includes observed parent companions", () => {
    const input = pair();
    input[1]!.hasFreeUploadSlot = false; input[1]!.online = false;
    input[1]!.uploadSpeed = 500; input[1]!.queueLength = 9;
    const cover = candidate("@@/Album", "peer", "cover.jpg");
    cover.files[0]!.extension = "jpg"; cover.audioFileCount = 0;
    const aggregate = addDiscFolderCandidates([...input, cover], tracks)[3]!;
    expect(aggregate).toMatchObject({ online: false, hasFreeUploadSlot: false, uploadSpeed: 500, queueLength: 9, totalSizeBytes: 300, audioFileCount: 2 });
    input[0]!.uploadSpeed = null;
    expect(addDiscFolderCandidates(input, tracks)[2]!.uploadSpeed).toBeNull();
  });
  it.each(["other-peer", "other-parent", "missing-disc", "duplicate-disc", "extra-disc", "flat-audio", "extras-audio", "duplicate-basename", "case-collision", "wrong-prefix", "unsafe-path", "wrong-folder", "unsafe-peer", "unsafe-size", "oversized-total"])("refuses %s grouping without altering original search claims", (kind) => {
    const input = pair();
    if (kind === "other-peer") input[1]!.username = "different";
    if (kind === "other-parent") input[1] = candidate("@@/Other/CD2");
    if (kind === "missing-disc") input.pop();
    if (kind === "duplicate-disc") input[1] = candidate("@@/Album/Disc1");
    if (kind === "extra-disc") input.push(candidate("@@/Album/CD3"));
    if (kind === "flat-audio") input.push(candidate("@@/Album"));
    if (kind === "extras-audio") input.push(candidate("@@/Album/Extras"));
    if (kind === "duplicate-basename") input[1]!.files[0]!.filename = "@@/Album/CD2/01 Opening.flac";
    if (kind === "case-collision") input[1]!.files[0]!.filename = "@@/Album/CD2/01 OPENING.flac";
    if (kind === "wrong-prefix") input[1]!.files[0]!.filename = "@@/Album/CD2/CD1 - 01 Closing.flac";
    if (kind === "unsafe-path") input[1] = candidate("@@/Album/../CD2");
    if (kind === "wrong-folder") input[1]!.files[0]!.filename = "@@/Other/CD2/01 Closing.flac";
    if (kind === "unsafe-peer") for (const item of input) item.username = "peer\u0000ambiguous";
    if (kind === "unsafe-size") input[1]!.files[0]!.sizeBytes = 0.5;
    if (kind === "oversized-total") for (const item of input) item.files[0]!.sizeBytes = Number.MAX_SAFE_INTEGER;
    const before = structuredClone(input);
    expect(addDiscFolderCandidates(input, tracks)).toEqual(before);
    expect(input).toEqual(before);
  });
  it("requires full multi-disc edition evidence and bounds aggregate input", () => {
    expect(addDiscFolderCandidates(pair(), [tracks[0]!])).toHaveLength(2);
    const input = pair();
    input[0]!.files = Array.from({ length: 5000 }, (_, index) => ({ filename: `@@/Album/CD1/${index}.flac`, sizeBytes: 1, extension: "flac" }));
    expect(addDiscFolderCandidates(input, tracks)).toHaveLength(2);
  });
});
