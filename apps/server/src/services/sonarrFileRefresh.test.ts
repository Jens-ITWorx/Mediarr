import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import type { DonorFile, StatResult } from "@mediarr/migration";
import { refreshSonarrFileEvidence } from "./sonarrFileRefresh.js";

const mtime = "2026-12-01T08:00:00.000Z";
const later = "2026-12-24T08:00:00.000Z";
const stat = (inode: string, more: Partial<StatResult> = {}): StatResult =>
  ({ sizeBytes: 100, mtime, deviceId: "70", inode, linkCount: 1, ...more });
const donor = (path: string): DonorFile => ({
  domain: "episode", provider: "tvdb", externalId: "1", itemTitle: "Show", donorPath: path, sizeBytes: 100,
  season: 1, episodes: [1], dateAdded: null, quality: "WEBDL-2160p", resolution: 2160, languages: [], mediaInfo: null,
});

it("follows a renumbered mount, a returned file and replaced bytes, and leaves a contested file alone", async () => {
  const context = await createSqliteTestDb();
  try {
    const db = context.handle.db;
    const inventory = new FileAssetRepository(db);
    const add = (name: string, inode: string, more: object = {}) => inventory.upsertByPath({
      path: `/Series/${name}.mkv`, sizeBytes: 100, mtime, deviceId: "62", inode, linkCount: 1,
      quickHash: "hash", importQuality: "WEBDL-1080p", mediaInfo: { width: 1920 }, ...more,
    });
    const renumbered = await add("renumbered", "1");
    const returned = await add("returned", "2");
    await inventory.markMissing(returned.id);
    const replaced = await add("replaced", "3", { sizeBytes: 90 });
    const contested = await add("contested", "4");
    await add("owner", "40", { deviceId: "70" });
    const current = await add("current", "5", { deviceId: "70" });
    const evidence = new Map([
      [renumbered.path, stat("1")], [returned.path, stat("2")], [replaced.path, stat("30", { mtime: later })],
      [contested.path, stat("40")], [current.path, stat("5")], ["/Series/unregistered.mkv", stat("6")],
    ]);
    const [contestedBefore, currentBefore] = [await inventory.get(contested.id), await inventory.get(current.id)];
    const files = [...evidence].map(([path, value]) => ({ path, file: donor(path), evidence: value }));
    expect(await refreshSonarrFileEvidence(db, files)).toBe(3); // renumbered, replaced and returned

    // The same bytes keep what was measured on them.
    for (const asset of [renumbered, returned])
      expect(await inventory.get(asset.id)).toMatchObject({
        device_id: "70", missing_since: null, quick_hash: "hash", import_quality: "WEBDL-1080p", media_info: asset.media_info,
      });
    expect(await inventory.get(replaced.id)).toMatchObject({
      size_bytes: 100, mtime: later, inode: "30", quick_hash: null, media_info: null, import_quality: "WEBDL-2160p",
    });
    expect(await inventory.get(contested.id)).toEqual(contestedBefore);
    expect(await inventory.get(current.id)).toEqual(currentBefore);
    expect(await refreshSonarrFileEvidence(db, files)).toBe(0);
  } finally {
    await context.cleanup();
  }
});
