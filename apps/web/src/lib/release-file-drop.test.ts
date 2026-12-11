import { describe, expect, it } from "vitest";
import { clientsForReleaseFile, nzbTitle, pickReleaseFile, releaseFileKind, toBase64, torrentName } from "./release-file-drop.js";

const bstr = (s: string) => `${s.length}:${s}`;
const torrent = (name: string) =>
  new TextEncoder().encode(`d${bstr("announce")}${bstr("http://t.invalid/a")}${bstr("comment")}l${bstr("x")}i3ee${bstr("info")}d${bstr("length")}i10e${bstr("name")}${bstr(name)}${bstr("piece length")}i16384eee`);

describe("dropping a .torrent or .nzb on the window (SN030)", () => {
  it("only takes .torrent and .nzb files within the size limit", () => {
    expect(releaseFileKind("Dune.TORRENT")).toBe("torrent");
    expect(releaseFileKind("x.nzb")).toBe("nzb");
    expect(releaseFileKind("x.zip")).toBeNull();
    expect(pickReleaseFile([{ name: "a.jpg", size: 10 }, { name: "b.nzb", size: 10 }])?.name).toBe("b.nzb");
    expect(pickReleaseFile([{ name: "big.torrent", size: 5 * 1024 * 1024 }])).toBeNull();
  });
  it("reads the release name from a torrent and the title from an NZB", () => {
    expect(torrentName(torrent("Dune.2021.2160p.WEB-DL"))).toBe("Dune.2021.2160p.WEB-DL");
    expect(torrentName(new TextEncoder().encode("garbage"))).toBeNull();
    expect(torrentName(new TextEncoder().encode("d4:infod4:name99:x"))).toBeNull();
    expect(nzbTitle('<nzb><head><meta type="title">Arrival.2016</meta></head></nzb>', "a.nzb")).toBe("Arrival.2016");
    expect(nzbTitle("<nzb></nzb>", "Some.Release.nzb")).toBe("Some.Release");
    expect(nzbTitle("<html/>", "a.nzb")).toBeNull();
  });
  it("offers only enabled clients of the matching protocol", () => {
    const clients = [
      { id: "q", name: "qBit", enabled: true, protocol: "torrent" },
      { id: "s", name: "SAB", enabled: true, protocol: "usenet" },
      { id: "off", name: "Old", enabled: false, protocol: "torrent" },
    ];
    expect(clientsForReleaseFile(clients, "torrent").map((c) => c.id)).toEqual(["q"]);
    expect(clientsForReleaseFile(clients, "nzb").map((c) => c.id)).toEqual(["s"]);
  });
  it("encodes large files without overflowing", () => {
    const bytes = new Uint8Array(100_000).fill(65);
    expect(atob(toBase64(bytes)).length).toBe(100_000);
  });
});
