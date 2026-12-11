import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractMobiCover, extractPdfCover } from "./book-format-artwork.js";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))
  );
});
const jpeg = Buffer.from([255, 216, 255, 224, 0, 0, 0, 0, 255, 217]);
function fixture(cover = jpeg) {
  const start = 104;
  const header = Buffer.alloc(280);
  header.write("MOBI", 16);
  header.writeUInt32BE(232, 20);
  header.writeUInt32BE(1, 108);
  header.writeUInt32BE(0x40, 128);
  header.write("EXTH", 248);
  header.writeUInt32BE(24, 252);
  header.writeUInt32BE(1, 256);
  header.writeUInt32BE(201, 260);
  header.writeUInt32BE(12, 264);
  header.writeUInt32BE(1, 268);
  const pdb = Buffer.alloc(start);
  pdb.write("BOOKMOBI", 60);
  pdb.writeUInt16BE(3, 76);
  pdb.writeUInt32BE(start, 78);
  pdb.writeUInt32BE(start + header.length, 86);
  pdb.writeUInt32BE(start + header.length + 8, 94);
  return Buffer.concat([pdb, header, Buffer.from("NOTCOVER"), cover]);
}
async function extract(bytes: Buffer) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "mediarr-mobi-cover-"));
  folders.push(folder);
  const file = path.join(folder, "book.mobi");
  await writeFile(file, bytes);
  return extractMobiCover(file);
}

describe("declared MOBI cover", () => {
  it("reads EXTH cover offset relative to the first image without taking the preceding record", async () => {
    expect(await extract(fixture())).toEqual(jpeg);
  });
  it.each([
    "encryption",
    "offset",
    "duplicate-offset",
    "exth-length",
    "exth-count",
    "missing-cover",
  ])("fails closed for invalid %s metadata", async (kind) => {
    const bytes = fixture();
    if (kind === "encryption") bytes.writeUInt16BE(2, 104 + 12);
    if (kind === "offset") bytes.writeUInt32BE(bytes.length + 1, 94);
    if (kind === "duplicate-offset") bytes.writeUInt32BE(bytes.readUInt32BE(86), 94);
    if (kind === "exth-length") bytes.writeUInt32BE(4, 104 + 264);
    if (kind === "exth-count") bytes.writeUInt32BE(4097, 104 + 256);
    if (kind === "missing-cover") bytes.writeUInt32BE(202, 104 + 260);
    expect(await extract(bytes)).toBeNull();
  });
  it("rejects text masquerading as an image and oversized image records", async () => {
    expect(await extract(fixture(Buffer.from("book text is not a cover")))).toBeNull();
    expect(await extract(fixture(Buffer.alloc(4 * 1024 ** 2 + 1)))).toBeNull();
  });
  it("rejects short files without reading outside the file", async () => {
    expect(await extract(Buffer.alloc(10))).toBeNull();
  });
});

function pdfFixture(encrypted = false) {
  const content = "0.1 0.3 0.8 rg 0 0 200 300 re f";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 4 0 R /Resources << >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  if (encrypted)
    objects.push(
      `<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${"00".repeat(32)}> /U <${"00".repeat(32)}> >>`
    );
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${encrypted ? `/Encrypt 5 0 R /ID [<${"00".repeat(16)}> <${"00".repeat(16)}>]` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

describe("isolated PDF first page", () => {
  async function render(bytes: Buffer) {
    const folder = await mkdtemp(path.join(os.tmpdir(), "mediarr-pdf-cover-"));
    folders.push(folder);
    const file = path.join(folder, "book.pdf");
    await writeFile(file, bytes);
    return extractPdfCover(file);
  }
  it("renders a real PDF page into a PNG bounded to800 pixels", async () => {
    const image = await render(pdfFixture());
    expect(image).not.toBeNull();
    expect(image!.subarray(1, 4).toString()).toBe("PNG");
    expect(image!.readUInt32BE(16)).toBe(534);
    expect(image!.readUInt32BE(20)).toBe(800);
  });
  it("rejects malformed documents and oversized sources", async () => {
    expect(await render(Buffer.from("%PDF-1.4\ninvalid document"))).toBeNull();
    expect(await render(Buffer.alloc(64 * 1024 ** 2 + 1))).toBeNull();
  });
  it("does not request or bypass passwords for an encrypted PDF", async () => {
    expect(await render(pdfFixture(true))).toBeNull();
  });
});
