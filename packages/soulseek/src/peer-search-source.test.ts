import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SoulseekAcquisition } from "./acquisition.js";
import type { WantedTrack } from "./matching.js";
import type { PeerCandidate, PeerSearchSource } from "./types.js";

/** Master TODO 200 — acquisition decides over any PeerSearchSource, not only the slskd client. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const wanted: WantedTrack[] = [
  { id: "t1", trackNumber: 1, discNumber: 1, title: "One", durationSeconds: 100 },
  { id: "t2", trackNumber: 2, discNumber: 1, title: "Two", durationSeconds: 120 },
];
const candidate = (folder: string, files: string[]): PeerCandidate => ({
  id: `peer:${folder}`,
  username: "peer",
  online: true,
  hasFreeUploadSlot: true,
  uploadSpeed: 1_000_000,
  queueLength: 0,
  folder,
  files: files.map((filename) => ({
    filename: `${folder}\\${filename}`,
    sizeBytes: 30_000_000,
    extension: "flac",
  })),
  totalSizeBytes: files.length * 30_000_000,
  audioFileCount: files.length,
  observedAt: "2026-10-23T00:00:00.000Z",
});

it("searches through the contract and picks the complete folder", async () => {
  const queries: string[] = [];
  const source: PeerSearchSource = {
    key: "fixture",
    async search(text) {
      queries.push(text);
      return [
        candidate("@@/Partial", ["01 - One.flac"]),
        candidate("@@/Complete", ["01 - One.flac", "02 - Two.flac"]),
      ];
    },
  };
  const decision = await new SoulseekAcquisition(ctx.handle.db, source).searchAndDecide(
    "album:fixture",
    [{ strategy: "album", query: "Fixture Album" }],
    wanted,
    { requireComplete: true, minFormatTier: "lossless" }
  );
  expect(queries).toEqual(["Fixture Album"]);
  expect(decision.winner?.candidate.folder).toBe("@@/Complete");
});
