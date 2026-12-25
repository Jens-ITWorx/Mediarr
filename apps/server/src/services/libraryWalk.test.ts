import { expect, it, vi } from "vitest";
import path from "node:path";
import { walkDecoder } from "./libraryWalk.js";

function fixture() {
  const sink = {
    directory: vi.fn(),
    offline: vi.fn(),
    file: vi.fn(),
    collision: vi.fn(),
    issue: vi.fn(),
    fold: (s: string) => s.normalize("NFC").toLowerCase(),
  };
  return { sink, decoder: walkDecoder(["root", "offline"], sink) };
}
function stat(mode: number) {
  const bytes = Buffer.alloc(112);
  bytes.writeDoubleLE(mode, 8);
  bytes.writeDoubleLE(27, 64);
  return bytes;
}
function entry(kind: string, name: string, prior = "") {
  const head = Buffer.alloc(5);
  head[0] = kind.charCodeAt(0);
  head.writeUInt16LE(Buffer.byteLength(name), 1);
  head.writeUInt16LE(Buffer.byteLength(prior), 3);
  return Buffer.concat([head, Buffer.from(name), Buffer.from(prior)]);
}
function dir(kind: string, count: number) {
  return Buffer.concat([Buffer.from([kind.charCodeAt(0), count, 0, 0, 0]), stat(0o40755)]);
}

it("decodes split metadata, DFS, exclusions, Unicode, entry errors and an offline root", () => {
  const { sink, decoder } = fixture();
  const data = Buffer.concat([
    dir("A", 5),
    entry("I", ".mediarr-recycle"),
    entry("D", "A"),
    entry("D", "B"),
    entry("E", "a", "A"),
    Buffer.from([13, 0]),
    entry("S", "link"),
    dir("U", 2),
    entry("F", "e\u0301"),
    stat(0o100644),
    entry("F", "\u00e9"),
    stat(0o100644),
    dir("A", 0),
    Buffer.from([82, 2, 0, 90]),
  ]);
  for (const byte of data) decoder.consume(Buffer.from([byte]));
  decoder.finish();
  expect(sink.directory.mock.calls.map((c) => c[0])).toEqual([
    "root",
    path.join("root", "B"),
    path.join("root", "A"),
  ]);
  expect(sink.directory.mock.calls[0]![2].has(".mediarr-recycle")).toBe(true);
  expect(sink.file.mock.calls[0]![1].isFile()).toBe(true);
  expect(sink.file.mock.calls[0]![1].size).toBe(27);
  expect(sink.issue.mock.calls.map((c) => c[1])).toEqual(["EACCES", "symlink-not-traversed"]);
  expect(sink.offline).toHaveBeenCalledWith("offline", "ENOENT");
  expect(sink.collision.mock.calls).toEqual([
    [path.join("root", "A"), path.join("root", "a")],
    [path.join("root", "B", "e\u0301"), path.join("root", "B", "\u00e9")],
  ]);
});
it("refuses traversal names, forged exclusions and incomplete directory evidence", () => {
  for (const payload of [
    entry("D", ".."),
    entry("F", "a/b"),
    entry("D", ".mediarr-recycle"),
    entry("I", "file"),
    entry("D", "unvisited"),
    entry("F", "short"),
    Buffer.from("Z"),
  ]) {
    const { decoder } = fixture();
    expect(() => {
      decoder.consume(Buffer.concat([dir("A", 1), payload]));
      decoder.finish();
    }).toThrow("Invalid scanner stream");
  }
});
