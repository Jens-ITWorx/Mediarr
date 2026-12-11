import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import AdmZip from "adm-zip";
import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import {
  inspectExistingBook,
  registerExistingBook,
  inspectExistingAudiobook,
  registerExistingAudiobook,
} from "./existing-books.js";

async function asset(db: Db, id: string, file: string) {
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: file,
      size_bytes: 1,
      mtime: now,
      device_id: null,
      inode: null,
      link_count: 1,
      media_info: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
      verified_at: now,
      missing_since: null,
      discovered_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
}
it("registers embedded EPUB truth in place idempotently, preserves monitoring, and rejects malformed files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "existing-books-"));
  const ctx = await createSqliteTestDb();
  try {
    const file = path.join(dir, "Misleading - Filename.epub");
    const zip = new AdmZip();
    zip.addFile("mimetype", Buffer.from("application/epub+zip"));
    zip.addFile(
      "META-INF/container.xml",
      Buffer.from(
        '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'
      )
    );
    zip.addFile(
      "content.opf",
      Buffer.from(
        "<package><metadata><dc:title>Actual Book</dc:title><dc:creator>Actual Author</dc:creator></metadata></package>"
      )
    );
    await writeFile(file, zip.toBuffer());
    const before = await readFile(file);
    const evidence = await inspectExistingBook(file);
    expect(evidence).toMatchObject({
      title: "Actual Book",
      author: "Actual Author",
      source: "embedded",
    });
    await asset(ctx.handle.db, "book-file", file);
    const id = await registerExistingBook(ctx.handle.db, evidence!, "book-file");
    expect(
      (
        await ctx.handle.db
          .selectFrom("works")
          .select("monitored")
          .where("identity_id", "=", id)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    await ctx.handle.db
      .updateTable("works")
      .set({ monitored: 1, title: "Manual title" })
      .where("identity_id", "=", id)
      .execute();
    expect(await registerExistingBook(ctx.handle.db, evidence!, "book-file")).toBe(id);
    expect(await ctx.handle.db.selectFrom("book_editions").selectAll().execute()).toHaveLength(1);
    expect(
      await ctx.handle.db
        .selectFrom("works")
        .selectAll()
        .where("identity_id", "=", id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ monitored: 1, title: "Manual title" });
    expect(await readFile(file)).toEqual(before);
    const bad = path.join(dir, "Author - Broken.epub");
    await writeFile(bad, "not an EPUB");
    expect(await inspectExistingBook(bad)).toBeNull();
  } finally {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
it("preserves title separators in explicit author-title PDF filenames", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "existing-pdf-"));
  try {
    const file = path.join(dir, " Carlton - Cat and Mouse 1 - Haunting Adeline.pdf");
    await writeFile(file, "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF");
    expect(await inspectExistingBook(file)).toMatchObject({
      author: "Carlton",
      title: "Cat and Mouse 1 - Haunting Adeline",
      source: "filename",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("registers one proven audio file using bounded ABS sidecar evidence and refuses multipart uncertainty", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "existing-audio-"));
  const ctx = await createSqliteTestDb();
  try {
    const file = path.join(dir, "book.mp3");
    await writeFile(file, "synthetic audio fixture");
    await writeFile(
      path.join(dir, "metadata.json"),
      JSON.stringify({ title: "Audio Book", authors: ["Author"], narrators: ["Reader"] })
    );
    const probe = async () =>
      JSON.stringify({
        streams: [{ codec_type: "audio", codec_name: "mp3" }],
        format: { format_name: "mp3", duration: "100", tags: {} },
      });
    const evidence = await inspectExistingAudiobook(file, probe);
    expect(evidence).toMatchObject({ title: "Audio Book", author: "Author", source: "sidecar" });
    await asset(ctx.handle.db, "audio-file", file);
    const id = await registerExistingAudiobook(ctx.handle.db, evidence!, "audio-file");
    expect(await registerExistingAudiobook(ctx.handle.db, evidence!, "audio-file")).toBe(id);
    expect(await ctx.handle.db.selectFrom("audiobook_parts").selectAll().execute()).toHaveLength(1);
    expect(
      (await ctx.handle.db.selectFrom("audiobook_editions").selectAll().executeTakeFirstOrThrow())
        .monitored
    ).toBe(0);
    expect(await readFile(file, "utf8")).toBe("synthetic audio fixture");
    const multipart = async () =>
      JSON.stringify({
        streams: [{ codec_type: "audio", codec_name: "mp3" }],
        format: { format_name: "mp3", tags: { track: "1/12" } },
      });
    expect(await inspectExistingAudiobook(file, multipart)).toBeNull();
    const secondPart = path.join(dir, "02 - Chapter.mp3");
    await writeFile(secondPart, "another synthetic chapter");
    expect(await inspectExistingAudiobook(file, probe)).toBeNull();
    await rm(secondPart);
    expect(await inspectExistingAudiobook(file, probe)).not.toBeNull();
    await writeFile(path.join(dir, "metadata.json"), "x".repeat(1048577));
    expect(await inspectExistingAudiobook(file, probe)).toBeNull();
  } finally {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
