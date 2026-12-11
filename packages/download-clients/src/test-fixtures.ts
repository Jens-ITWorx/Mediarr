import { createHash } from "node:crypto";

/** Builds a minimal valid single-file .torrent and returns the expected v1 infohash. */
export function buildTestTorrent(name = "mediarr-test.bin"): {
  bytes: Buffer;
  infohash: string;
  payload: Buffer;
} {
  const payload = Buffer.alloc(16384);
  const pieces = createHash("sha1").update(payload).digest();
  const bstr = (s: string): string => `${s.length}:${s}`;
  const infoDict = Buffer.concat([
    Buffer.from(
      `d${bstr("length")}i16384e${bstr("name")}${bstr(name)}${bstr("piece length")}i16384e${bstr("pieces")}20:`
    ),
    pieces,
    Buffer.from("e"),
  ]);
  const announce = "http://tracker.invalid/announce";
  const bytes = Buffer.concat([
    Buffer.from(`d${bstr("announce")}${bstr(announce)}${bstr("info")}`),
    infoDict,
    Buffer.from("e"),
  ]);
  const infohash = createHash("sha1").update(infoDict).digest("hex");
  return { bytes, infohash, payload };
}
