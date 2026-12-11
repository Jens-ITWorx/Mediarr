import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import type { Db } from "@mediarr/database";
import { SoulseekAcquisition } from "./acquisition.js";
import type { SlskdClient } from "./client.js";
import type { PeerCandidate } from "./types.js";

/** Music release restrictions are current when the winner's evidence is written. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const wanted = [1, 2].map((n) => ({
  id: `track-${n}`,
  trackNumber: n,
  discNumber: 1,
  title: `Unique title ${n}`,
  durationSeconds: null,
}));
const peer = (username: string, folder: string, uploadSpeed: number): PeerCandidate => ({
  id: username,
  username,
  online: true,
  hasFreeUploadSlot: true,
  uploadSpeed,
  queueLength: 0,
  folder,
  observedAt: new Date().toISOString(),
  totalSizeBytes: 2,
  audioFileCount: 2,
  files: wanted.map((track) => ({
    filename: `${folder}\\0${track.trackNumber} ${track.title}.flac`,
    extension: "flac",
    sizeBytes: 1,
  })),
});
const client = {
  search: async () => [
    peer("livePeer", "@@share\\Artist\\Album (Live)", 10_000),
    peer("studioPeer", "@@share\\Artist\\Album", 1),
  ],
} as unknown as SlskdClient;
const policy = { requireComplete: true, minFormatTier: "lossless" as const };
const rejectLive = {
  name: "No live",
  enabled: true,
  mode: "reject" as const,
  scope: { type: "domain" as const, id: "music" as const },
  alternatives: [{ type: "phrase" as const, value: "live" }],
  preferenceScore: 0,
};

it("applies a Music rule from the start of a run", async () => {
  await new ReleaseRestrictionRepository(ctx.handle.db).create(rejectLive);
  const decision = await new SoulseekAcquisition(ctx.handle.db, client).searchAndDecide(
    "album:a",
    [{ strategy: "album", query: "Artist Album" }],
    wanted,
    policy
  );
  expect(decision.winner?.candidate.username).toBe("studioPeer");
});

it("re-ranks under a rule created after ranking but before the evidence write", async () => {
  let edited = false;
  const persistEvidence = async <T>(edit: (db: Db) => Promise<T>) => {
    if (!edited) {
      edited = true;
      await new ReleaseRestrictionRepository(ctx.handle.db).create(rejectLive);
    }
    return edit(ctx.handle.db);
  };
  const decision = await new SoulseekAcquisition(ctx.handle.db, client).searchAndDecide(
    "album:a",
    [{ strategy: "album", query: "Artist Album" }],
    wanted,
    policy,
    {
      qualityPolicy: {} as never,
      assertCurrent: async () => undefined,
      persistEvidence,
    }
  );
  expect(edited).toBe(true);
  expect(decision.winner?.candidate.username).toBe("studioPeer");
  const live = decision.evaluations.find((e) => e.candidate.username === "livePeer")!;
  expect(live.rejections).toContain('Release restriction "No live": rejected text matched');
});

it("ignores indexed-only global rules for Soulseek", async () => {
  await new ReleaseRestrictionRepository(ctx.handle.db).create({
    ...rejectLive,
    name: "Indexed: no live",
    scope: { type: "global", id: null },
  });
  const decision = await new SoulseekAcquisition(ctx.handle.db, client).searchAndDecide(
    "album:a",
    [{ strategy: "album", query: "Artist Album" }],
    wanted,
    policy
  );
  expect(decision.winner?.candidate.username).toBe("livePeer");
});
