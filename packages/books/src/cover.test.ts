import { afterEach, describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { extractEpubCover } from "./cover.js";
import { EpubCoverZip } from "./epub-cover-zip.js";

const directories: string[] = [];
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
async function fixture(manifest: string, additions: Record<string, Buffer | string>, guide = "") {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "mediarr-cover-"));
  directories.push(directory);
  const zip = new AdmZip();
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from(
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'
    )
  );
  zip.addFile(
    "OEBPS/content.opf",
    Buffer.from(`<package><manifest>${manifest}</manifest>${guide}</package>`)
  );
  for (const [name, bytes] of Object.entries(additions)) zip.addFile(name, Buffer.from(bytes));
  const filename = path.join(directory, "book.epub");
  await fsp.writeFile(filename, zip.toBuffer());
  return filename;
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fsp.rm(directory, { recursive: true, force: true }))
  );
});

describe("bounded EPUB cover inspection", () => {
  it.each(["true", "false", "absent"])(
    "requires an affirmative Calibre declaration on the first spine page (%s)",
    async (marker) => {
      const filename = await fixture(
        '<item id="page" href="part/titlepage.xhtml" media-type="application/xhtml+xml"/><item id="front" href="cover.jpg" media-type="image/jpeg"/>',
        {
          "OEBPS/part/titlepage.xhtml": `<html><head>${marker === "absent" ? "" : `<meta name="calibre:cover" content="${marker}"/>`}</head><body><svg><image xlink:href="../cover.jpg"/></svg></body></html>`,
          "OEBPS/cover.jpg": jpeg,
        },
        '<spine><itemref idref="page"/></spine>'
      );
      const result = await extractEpubCover(filename);
      expect(result.evidence.declared).toBe(marker === "true");
      if (marker === "true") expect(result.cover?.origin).toBe("OEBPS/cover.jpg");
      else expect(result.cover).toBeNull();
    }
  );

  it("reads a declared image from an archive over 128 MiB without buffering its padding", async () => {
    const filename = await fixture(
      '<item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>',
      { "OEBPS/cover.jpg": jpeg }
    );
    const original = await fsp.readFile(filename);
    const end = original.length - 22;
    const directoryOffset = original.readUInt32LE(end + 16);
    const relocated = Buffer.from(original.subarray(directoryOffset));
    const newOffset = 129 * 1024 * 1024;
    relocated.writeUInt32LE(newOffset, relocated.length - 6);
    const handle = await fsp.open(filename, "r+");
    try {
      await handle.write(relocated, 0, relocated.length, newOffset);
    } finally {
      await handle.close();
    }
    const result = await extractEpubCover(filename);
    expect(Buffer.from(result.cover!.bytes)).toEqual(jpeg);
  });

  it("resolves escaped cover references relative to the package", async () => {
    const filename = await fixture(
      '<item id="cover" href="images/My%20Cover.jpg#front" media-type="image/jpeg" properties="cover-image"/>',
      { "OEBPS/images/My Cover.jpg": jpeg }
    );
    expect((await extractEpubCover(filename)).cover?.origin).toBe("OEBPS/images/My Cover.jpg");
  });

  it("follows an EPUB2 guide declaration through a single SVG image wrapper", async () => {
    const filename = await fixture(
      '<item id="page" href="cover.xhtml" media-type="application/xhtml+xml"/>',
      {
        "OEBPS/cover.xhtml":
          '<html><body><svg><image xlink:href="images/front.jpg"/></svg></body></html>',
        "OEBPS/images/front.jpg": jpeg,
      },
      '<guide><reference type="cover" href="cover.xhtml#front"/></guide>'
    );
    const result = await extractEpubCover(filename);
    expect(result.evidence.declared).toBe(true);
    expect(result.cover?.origin).toBe("OEBPS/images/front.jpg");
  });

  it.each([
    '<img src="https://example.com/cover.jpg"/>',
    '<img src="front.jpg"/><img src="logo.jpg"/>',
  ])("does not fetch remote or guess ambiguous declared pages: %s", async (markup) => {
    const filename = await fixture(
      '<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>',
      { "OEBPS/cover.xhtml": `<html><body>${markup}</body></html>`, "OEBPS/front.jpg": jpeg },
      '<guide><reference type="cover" href="cover.xhtml"/></guide>'
    );
    const result = await extractEpubCover(filename);
    expect(result.cover).toBeNull();
    expect(result.evidence.declared).toBe(true);
  });

  it("rejects a corrupt selected entry without returning unchecked raster bytes", async () => {
    const filename = await fixture(
      '<item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>',
      { "OEBPS/cover.jpg": jpeg }
    );
    const bytes = await fsp.readFile(filename);
    const central = bytes.readUInt32LE(bytes.length - 6);
    bytes.writeUInt32LE((bytes.readUInt32LE(central + 16) ^ 1) >>> 0, central + 16);
    await fsp.writeFile(filename, bytes);
    expect((await extractEpubCover(filename)).cover).toBeNull();
  });

  it("bounds actual inflation even when selected entry sizes are forged small", async () => {
    const filename = await fixture(
      '<item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>',
      { "OEBPS/cover.jpg": Buffer.alloc(5 * 1024 * 1024, 1) }
    );
    const bytes = await fsp.readFile(filename);
    let central = bytes.readUInt32LE(bytes.length - 6);
    while (bytes.readUInt32LE(central) === 0x02014b50) {
      const nameLength = bytes.readUInt16LE(central + 28);
      if (
        bytes.subarray(central + 46, central + 46 + nameLength).toString() === "OEBPS/cover.jpg"
      ) {
        bytes.writeUInt32LE(1, central + 24);
        bytes.writeUInt32LE(1, bytes.readUInt32LE(central + 42) + 22);
        break;
      }
      central +=
        46 + nameLength + bytes.readUInt16LE(central + 30) + bytes.readUInt16LE(central + 32);
    }
    await fsp.writeFile(filename, bytes);
    const archive = await EpubCoverZip.open(filename);
    try {
      await expect(
        archive.readBytes(archive.getEntry("OEBPS/cover.jpg")!, 4 * 1024 * 1024, "cover")
      ).rejects.toThrow();
    } finally {
      await archive.close();
    }
  });
});
