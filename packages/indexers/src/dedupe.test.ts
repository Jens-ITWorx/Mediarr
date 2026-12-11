import { describe, expect, it } from "vitest";
import { ReleaseDeduper } from "./dedupe.js";
import type { RawRelease } from "./types.js";

function release(title: string, indexerId: string): RawRelease {
  return {
    indexerId,
    indexerName: indexerId,
    title,
    guid: `${indexerId}:${title}`,
    downloadUrl: null,
    magnetUrl: null,
    infohash: null,
    sizeBytes: 1000,
    publishDate: null,
    seeders: 1,
    leechers: 0,
    categories: [],
    flags: [],
  };
}

describe("release deduplication identity", () => {
  it("groups Unicode titles with equivalent composition and punctuation", () => {
    const deduper = new ReleaseDeduper();
    deduper.add(release("Amélie.2001.1080p.WEB-DL", "one"));
    deduper.add(release("Ame\u0301lie 2001 1080p WEB DL", "two"));
    expect(deduper.groups()).toHaveLength(1);
    expect(deduper.groups()[0]?.sources).toHaveLength(2);
  });

  it("does not group distinct Unicode titles or empty normalized titles", () => {
    const deduper = new ReleaseDeduper();
    deduper.add(release("東京", "one"));
    deduper.add(release("大阪", "two"));
    deduper.add(release("!!!", "three"));
    deduper.add(release("???", "four"));
    expect(deduper.groups()).toHaveLength(4);
    expect(new Set(deduper.groups().map((group) => group.key)).size).toBe(4);
  });

  it("keeps empty-normalized source keys stable across repeated searches", () => {
    const first = new ReleaseDeduper();
    const second = new ReleaseDeduper();
    const item = release("!!!", "one");
    const firstResult = first.add(item);
    expect(first.add(item)).toMatchObject({ isNewGroup: false });
    expect(first.groups()).toHaveLength(1);
    expect(second.add(item).group.key).toBe(firstResult.group.key);
    expect(second.add(release("!!!", "two")).group.key).not.toBe(firstResult.group.key);
    expect(second.add({ ...item, infohash: "a".repeat(40) }).group.key).toBe(`unknown|${"a".repeat(40)}`);
  });

  it("does not disclose a provider secret embedded in an opaque source GUID", () => {
    const item = {
      ...release("!!!", "one"),
      guid: "https://provider.example/download?apikey=SECRET_SENTINEL",
    };
    const key = new ReleaseDeduper().add(item).group.key;
    expect(key).toMatch(/^unknown\|source:[a-f0-9]{64}$/);
    expect(key).not.toContain("SECRET_SENTINEL");
    expect(new ReleaseDeduper().add(item).group.key).toBe(key);
  });

  it("keeps protocol provenance for Unicode and opaque source identities", () => {
    for (const title of ["東京", "!!!"]) {
      const deduper = new ReleaseDeduper();
      const item = release(title, "one");
      deduper.add({ ...item, protocol: "torrent" });
      deduper.add({ ...item, protocol: "usenet" });
      deduper.add(item);
      expect(deduper.groups()).toHaveLength(3);
      expect(new Set(deduper.groups().map((group) => group.key)).size).toBe(3);
      expect(deduper.add({ ...item, protocol: "torrent" }).isNewGroup).toBe(false);
    }
  });
});
