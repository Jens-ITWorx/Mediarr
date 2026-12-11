import path from "node:path";
import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { lockBookIsbnWrite, type Db } from "@mediarr/database";
import { BookRepository } from "@mediarr/domain";
import { identifyBook, type BookTruth } from "@mediarr/books";
import {
  AudiobookRepository,
  probeAudiobookFile,
  extensionMatchesTruth,
  type AudioProbeRunner,
  type AudiobookProbe,
} from "@mediarr/audiobooks";

export interface BookEvidence {
  path: string;
  title: string;
  author: string;
  truth: BookTruth;
  source: "embedded" | "filename";
}
export interface AudiobookEvidence {
  path: string;
  title: string;
  author: string;
  probe: AudiobookProbe;
  narrators: string[];
  language: string | null;
  source: "tags" | "sidecar" | "filename";
}
const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 1000
    ? value.trim()
    : null;
function named(file: string): { title: string; author: string } | null {
  const parts = path.basename(file, path.extname(file)).split(" - ");
  const title = parts.slice(1).join(" - ").trim();
  return parts.length >= 2 && text(parts[0]) && text(title)
    ? { author: parts[0]!.trim(), title }
    : null;
}
async function regular(file: string): Promise<boolean> {
  const info = await lstat(file).catch(() => null);
  return !!info?.isFile() && !info.isSymbolicLink();
}
export async function inspectExistingBook(filePath: string): Promise<BookEvidence | null> {
  if (!(await regular(filePath))) return null;
  const truth = await identifyBook(filePath);
  if (
    !["epub", "pdf", "mobi", "azw3"].includes(truth.format) ||
    truth.extensionMismatch ||
    truth.warning
  )
    return null;
  const embedded =
    text(truth.title) && text(truth.authors[0])
      ? { title: text(truth.title)!, author: text(truth.authors[0])! }
      : null;
  const identity = embedded ?? named(filePath);
  return identity
    ? { path: filePath, ...identity, truth, source: embedded ? "embedded" : "filename" }
    : null;
}
/** Reads only the literal sibling metadata.json, with a hard byte budget and identity fence. */
async function sidecar(file: string): Promise<Record<string, unknown> | null> {
  const sibling = path.join(path.dirname(file), "metadata.json");
  const before = await lstat(sibling).catch(() => null);
  if (!before?.isFile() || before.isSymbolicLink() || before.size > 1048576) return null;
  const handle = await open(sibling, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    () => null
  );
  if (!handle) return null;
  try {
    const actual = await handle.stat();
    if (
      !actual.isFile() ||
      actual.dev !== before.dev ||
      actual.ino !== before.ino ||
      actual.size > 1048576
    )
      return null;
    const buffer = Buffer.alloc(1048577);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > 1048576) return null;
    const parsed: unknown = JSON.parse(buffer.subarray(0, offset).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
/** Bounded directory evidence for a whole-book file, shared with legacy registration readiness. */
export async function hasWholeAudiobookDirectory(filePath: string, hasChapters: boolean): Promise<boolean> {
  if ([".m4b", ".m4a"].includes(path.extname(filePath).toLowerCase()) && hasChapters) return true;
  try {
    const entries = await opendir(path.dirname(filePath));
    let inspected = 0;
    for await (const entry of entries) {
      if (++inspected > 2000) return false;
      if (entry.name === path.basename(filePath)) continue;
      if (/\.(?:mp3|m4a|m4b|aac|flac|ogg|opus|wav|wma|aiff?|alac)$/i.test(entry.name))
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function inspectExistingAudiobook(
  filePath: string,
  runner?: AudioProbeRunner
): Promise<AudiobookEvidence | null> {
  if (!(await regular(filePath))) return null;
  const probe = await probeAudiobookFile(filePath, runner).catch(() => null);
  if (
    !probe?.hasAudio ||
    probe.container === "unknown" ||
    !extensionMatchesTruth(path.extname(filePath), probe)
  )
    return null;
  // A chapter/part is not a whole-book representation. Leave uncertain sets for explicit review.
  if (
    (probe.tags.trackTotal ?? 1) > 1 ||
    (probe.tags.track ?? 1) > 1 ||
    (probe.tags.disc ?? 1) > 1 ||
    /\b(?:part|chapter|deel|cd|disc)[ ._-]*\d+/i.test(path.basename(filePath))
  )
    return null;
  // Track 1 without a track total is still ambiguous when other audio lives
  // beside it. Only an explicitly chaptered whole-book container is independent
  // of that directory evidence; never register the first chapter as a full book.
  if (!(await hasWholeAudiobookDirectory(filePath, probe.chapters.length > 0))) return null;
  const meta = await sidecar(filePath);
  const author = text(probe.tags.author) ?? text(probe.tags.albumArtist);
  const title = text(probe.tags.album) ?? text(probe.tags.title);
  const authors = Array.isArray(meta?.authors) ? meta.authors : [];
  const sideIdentity =
    text(meta?.title) && text(authors[0])
      ? { title: text(meta?.title)!, author: text(authors[0])! }
      : null;
  const identity = title && author ? { title, author } : (sideIdentity ?? named(filePath));
  if (!identity) return null;
  const narrators = text(probe.tags.narrator)
    ? [text(probe.tags.narrator)!]
    : Array.isArray(meta?.narrators)
      ? meta.narrators.map(text).filter((v): v is string => v !== null)
      : [];
  return {
    path: filePath,
    ...identity,
    probe,
    narrators,
    language: text(probe.language) ?? text(meta?.language),
    source: title && author ? "tags" : sideIdentity ? "sidecar" : "filename",
  };
}
async function work(db: Db, title: string, author: string): Promise<string> {
  const repo = new BookRepository(db);
  const existingAuthor = await db
    .selectFrom("authors")
    .select("identity_id")
    .where("name", "=", author)
    .executeTakeFirst();
  const authorId =
    existingAuthor?.identity_id ?? (await repo.createAuthor({ name: author, monitored: false }));
  const existing = await db
    .selectFrom("works")
    .select("identity_id")
    .where("author_identity_id", "=", authorId)
    .where("title", "=", title)
    .executeTakeFirst();
  if (existing) return existing.identity_id;
  const id = await repo.addWork(authorId, { title });
  await db.updateTable("works").set({ monitored: 0 }).where("identity_id", "=", id).execute();
  return id;
}
/** Existing metadata and monitoring are never changed. */
export async function registerExistingBook(
  db: Db,
  evidence: BookEvidence,
  fileAssetId: string
): Promise<string> {
  if (!db.isTransaction)
    return db.transaction().execute((tx) => registerExistingBook(tx, evidence, fileAssetId));
  await lockBookIsbnWrite(db);
  const attached = await db
    .selectFrom("edition_format_assets")
    .innerJoin("book_editions", "book_editions.id", "edition_format_assets.edition_id")
    .select("book_editions.work_identity_id")
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  if (attached) return attached.work_identity_id;
  const workId = await work(db, evidence.title, evidence.author);
  const repo = new BookRepository(db);
  const edition = await repo.addEdition(workId, {
    kind: "ebook",
    ...(evidence.truth.isbn ? { isbn: evidence.truth.isbn } : {}),
    ...(evidence.truth.language ? { language: evidence.truth.language } : {}),
  });
  await db.updateTable("book_editions").set({ monitored: 0 }).where("id", "=", edition).execute();
  await repo.attachFormatAsset(edition, fileAssetId, evidence.truth.format);
  return workId;
}
export async function registerExistingAudiobook(
  db: Db,
  evidence: AudiobookEvidence,
  fileAssetId: string
): Promise<string> {
  if (!db.isTransaction)
    return db.transaction().execute((tx) => registerExistingAudiobook(tx, evidence, fileAssetId));
  await lockBookIsbnWrite(db);
  const attached = await db
    .selectFrom("audiobook_parts")
    .innerJoin(
      "audiobook_representations",
      "audiobook_representations.id",
      "audiobook_parts.representation_id"
    )
    .select("audiobook_representations.edition_identity_id")
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  if (attached) return attached.edition_identity_id;
  const workId = await work(db, evidence.title, evidence.author);
  const repo = new AudiobookRepository(db);
  const edition = await repo.createEdition({
    workIdentityId: workId,
    narrators: evidence.narrators,
    language: evidence.language,
    totalDurationSeconds: evidence.probe.durationSeconds,
    expectedPartCount: 1,
  });
  await db
    .updateTable("audiobook_editions")
    .set({ monitored: 0 })
    .where("identity_id", "=", edition)
    .execute();
  const rep = await repo.createRepresentation({
    editionIdentityId: edition,
    kind: "single-file",
    container: evidence.probe.container,
    source: "acquired",
    isDefault: true,
    provenance: { operation: "register-existing", path: evidence.path, evidence: evidence.source },
  });
  await repo.addPart({
    representationId: rep,
    part: 1,
    fileAssetId,
    title: evidence.title,
    durationSeconds: evidence.probe.durationSeconds,
    status: "present",
  });
  await repo.setRepresentationStatus(rep, "filled", {
    partCount: 1,
    totalDurationSeconds: evidence.probe.durationSeconds,
  });
  return edition;
}
