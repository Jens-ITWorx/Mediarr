import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, expect, it } from "vitest";
import { inspectEpubDocumentFacts } from "./file-facts.js";
let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});
async function fixture(extra: Record<string, string> = {}, manifest = "", nav = true) {
  directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-book-file-facts-"));
  const zip = new AdmZip();
  const entries = {
    mimetype: "application/epub+zip",
    "META-INF/container.xml":
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    "OEBPS/content.opf": `<package version="3.0"><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>${nav ? '<item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>' : ""}${manifest}</manifest><spine><itemref idref="chapter"/></spine></package>`,
    "OEBPS/chapter.xhtml": "<html><body>Reflowable book</body></html>",
    "OEBPS/nav.xhtml":
      '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="page-list"><ol><li><a href="chapter.xhtml#p1">1</a></li><li><a href="chapter.xhtml#p2">2</a></li></ol></nav></body></html>',
    ...extra,
  };
  for (const [name, text] of Object.entries(entries)) zip.addFile(name, Buffer.from(text));
  const file = path.join(directory, "book.epub");
  await writeFile(file, zip.toBuffer());
  return file;
}
const encryption = (algorithm: string, resource = "OEBPS/chapter.xhtml") =>
  `<encryption><EncryptedData><EncryptionMethod Algorithm="${algorithm}"/><CipherData><CipherReference URI="${resource}"/></CipherData></EncryptedData></encryption>`;
it("reports explicit per-file pagination and supported clear-resource encryption evidence", async () => {
  expect(await inspectEpubDocumentFacts(await fixture())).toMatchObject({
    status: "verified",
    pageCount: 2,
    pageCountSource: "epub-page-list",
    drm: { status: "clear", evidence: "epub-no-resource-encryption" },
  });
});
it("never substitutes chapter counts or provider pages for unpaginated reflowable EPUB", async () => {
  expect(await inspectEpubDocumentFacts(await fixture({}, "", false))).toMatchObject({
    status: "verified",
    pageCount: null,
    pageCountSource: null,
    reason: "epub-pagination-unavailable",
  });
});
it("detects declared resource encryption without bypassing or reading protected chapter bytes", async () => {
  expect(
    await inspectEpubDocumentFacts(
      await fixture({
        "META-INF/encryption.xml": encryption("http://www.w3.org/2001/04/xmlenc#aes128-cbc"),
        "OEBPS/chapter.xhtml": "ciphertext",
      })
    )
  ).toMatchObject({ drm: { status: "detected", evidence: "epub-resource-encryption" } });
});
it("does not label known font-only obfuscation as DRM", async () => {
  expect(
    await inspectEpubDocumentFacts(
      await fixture(
        {
          "META-INF/encryption.xml": encryption(
            "http://www.idpf.org/2008/embedding",
            "OEBPS/font.otf"
          ),
          "OEBPS/font.otf": "obfuscated font",
        },
        '<item id="font" href="font.otf" media-type="font/otf"/>'
      )
    )
  ).toMatchObject({ drm: { status: "clear", evidence: "epub-font-obfuscation-only" } });
});
it.each(["malformed", "unsafe-entity", "false-font", "invalid-container"])(
  "never attests clear DRM on %s evidence",
  async (kind) => {
    const extra: Record<string, string> =
      kind === "invalid-container"
        ? { "META-INF/container.xml": "not xml" }
        : {
            "META-INF/encryption.xml":
              kind === "malformed"
                ? "<encryption><broken>"
                : kind === "unsafe-entity"
                  ? '<!DOCTYPE x [<!ENTITY nope SYSTEM "file:///secret">]><encryption>&nope;</encryption>'
                  : encryption("http://www.idpf.org/2008/embedding"),
          };
    expect((await inspectEpubDocumentFacts(await fixture(extra))).drm.status).toBe("unknown");
  }
);
