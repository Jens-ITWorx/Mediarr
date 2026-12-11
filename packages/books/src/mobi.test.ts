import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { identifyBook } from "./identify.js";
import { parseMobiBuffer } from "./mobi.js";

/**
 * Builds a minimal but structurally valid MOBI file: PalmDB header + record list, record 0 with
 * PalmDOC + MOBI headers, an EXTH block, and the full-name string. Values are what Calibre and
 * kindlegen write; the layout offsets follow the MobileRead documentation.
 */
function buildMobi(opts: { title: string; updatedTitle?: string; authors: string[]; isbn?: string; publisher?: string; date?: string; language?: string; version?: number; locale?: number }): Buffer {
  const enc = (s: string) => Buffer.from(s, "utf8");
  const exthRecords: Buffer[] = [];
  const rec = (type: number, data: Buffer) => {
    const b = Buffer.alloc(8 + data.length);
    b.writeUInt32BE(type, 0);
    b.writeUInt32BE(8 + data.length, 4);
    data.copy(b, 8);
    exthRecords.push(b);
  };
  for (const a of opts.authors) rec(100, enc(a));
  if (opts.publisher) rec(101, enc(opts.publisher));
  if (opts.isbn) rec(104, enc(opts.isbn));
  if (opts.date) rec(106, enc(opts.date));
  if (opts.language) rec(524, enc(opts.language));
  if (opts.updatedTitle) rec(503, enc(opts.updatedTitle));
  rec(105, enc("Science Fiction"));
  const exthBody = Buffer.concat(exthRecords);
  const exth = Buffer.alloc(12 + exthBody.length);
  exth.write("EXTH", 0, "latin1");
  exth.writeUInt32BE(exth.length, 4);
  exth.writeUInt32BE(exthRecords.length, 8);
  exthBody.copy(exth, 12);

  const mobiHeaderLength = 232;
  const mobi = Buffer.alloc(mobiHeaderLength);
  mobi.write("MOBI", 0, "latin1");
  mobi.writeUInt32BE(mobiHeaderLength, 4);
  mobi.writeUInt32BE(2, 8); // mobi type: book
  mobi.writeUInt32BE(65001, 12); // utf-8 (record offset 28)
  mobi.writeUInt32BE(opts.version ?? 6, 20); // file version (record offset 36)
  const fullName = enc(opts.title);
  const fullNameOffset = 16 + mobiHeaderLength + exth.length;
  mobi.writeUInt32BE(fullNameOffset, 68); // record offset 84
  mobi.writeUInt32BE(fullName.length, 72); // record offset 88
  mobi.writeUInt32BE(opts.locale ?? 9, 92); // record offset 108
  mobi.writeUInt32BE(0x40, 112); // EXTH present (record offset 128)

  const palmdoc = Buffer.alloc(16);
  palmdoc.writeUInt16BE(1, 0); // compression: none
  const record0 = Buffer.concat([palmdoc, mobi, exth, fullName, Buffer.alloc(2)]);
  const record1 = enc("<html>text</html>");

  const numRecords = 2;
  const header = Buffer.alloc(78 + numRecords * 8 + 2);
  header.write("Test Book", 0, "latin1");
  header.write("BOOKMOBI", 60, "latin1");
  header.writeUInt16BE(numRecords, 76);
  const r0 = header.length;
  header.writeUInt32BE(r0, 78);
  header.writeUInt32BE(r0 + record0.length, 78 + 8);
  return Buffer.concat([header, record0, record1]);
}

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-mobi-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("MOBI / AZW3 embedded metadata", () => {
  it("reads title, authors, ISBN, publisher, date, language and subjects from EXTH", () => {
    const buf = buildMobi({ title: "Dune", authors: ["Frank Herbert"], isbn: "978-0-441-01359-3", publisher: "Ace", date: "1965-08-01", language: "en" });
    expect(parseMobiBuffer(buf)).toEqual({
      title: "Dune",
      authors: ["Frank Herbert"],
      publisher: "Ace",
      language: "en",
      publishedYear: 1965,
      isbn: "9780441013593",
      description: null,
      subjects: ["Science Fiction"],
      kf8: false,
    });
  });

  it("prefers the updated title, falls back to the header locale for language, and flags KF8", () => {
    const buf = buildMobi({ title: "Working Title", updatedTitle: "Dune Messiah", authors: ["Frank Herbert", "Frank Herbert"], version: 8, locale: 19 });
    const meta = parseMobiBuffer(buf)!;
    expect(meta.title).toBe("Dune Messiah");
    expect(meta.authors).toEqual(["Frank Herbert"]);
    expect(meta.language).toBe("nl");
    expect(meta.kf8).toBe(true);
  });

  it("yields null for a non-PalmDB buffer and no throw for a truncated one", () => {
    expect(parseMobiBuffer(Buffer.from("%PDF-1.7 not a mobi at all, but long enough to pass the length check........................"))).toBeNull();
    const buf = buildMobi({ title: "Cut", authors: ["A"] });
    expect(() => parseMobiBuffer(buf.subarray(0, 120))).not.toThrow();
  });

  it("identifyBook reports MOBI truth instead of an empty container", async () => {
    const p = path.join(tmp, "dune.mobi");
    writeFileSync(p, buildMobi({ title: "Dune", authors: ["Frank Herbert"], isbn: "9780441013593", language: "en", date: "1965" }));
    const truth = await identifyBook(p);
    expect(truth.format).toBe("mobi");
    expect(truth).toMatchObject({ title: "Dune", authors: ["Frank Herbert"], isbn: "9780441013593", language: "en", publishedYear: 1965, warning: null });
  });
});
