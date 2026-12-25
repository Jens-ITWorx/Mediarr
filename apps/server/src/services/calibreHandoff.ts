import path from "node:path";
import { constants, lstat, open } from "node:fs/promises";
import type { Db } from "@mediarr/database";
import { CalibreHandoffClient, calibreSizeCap, isCalibreBook, type CalibreAddResult } from "@mediarr/integrations";
import type { HttpRequester } from "@mediarr/networking";
import { timedScan } from "./mediaServerScans.js";

/**
 * Calibre handoff after an import: every imported ebook is uploaded to the configured Calibre
 * library through the Content Server's add-book API. It travels on the same `reader.library.refresh`
 * outbox delivery as the Kavita/Komga/BookLore rescan, so deny-all/observe withholds it and an
 * exhausted delivery lands in Attention. Files are only read (never moved or deleted), one at a
 * time, through a no-follow handle whose identity and size must match the preflight check.
 */
export interface CalibreHandoffOutcome {
  status: "handed-off";
  library: string;
  added: number;
  duplicates: number;
}

/** Read an imported book for upload: a regular file, not a link, no larger than the cap. */
export async function readBookForHandoff(file: string, maxBytes: number): Promise<Buffer> {
  const before = await lstat(file);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(`${path.basename(file)} is not a regular file; Calibre handoff refused`);
  if (before.size > maxBytes) throw new Error(tooLarge(file, before.size, maxBytes));
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size)
      throw new Error(`${path.basename(file)} changed while it was being read; Calibre handoff refused`);
    const bytes = await handle.readFile();
    if (bytes.length !== current.size) throw new Error(`${path.basename(file)} changed while it was being read; Calibre handoff refused`);
    return bytes;
  } finally {
    await handle.close();
  }
}

function tooLarge(file: string, size: number, maxBytes: number): string {
  const mib = (bytes: number) => Math.ceil(bytes / 1_048_576);
  return `${path.basename(file)} is ${mib(size)} MiB, above the Calibre limit of ${mib(maxBytes)} MiB; handoff refused`;
}

export function calibreClient(http: HttpRequester, settings: Record<string, unknown>): CalibreHandoffClient {
  const str = (key: string) => (typeof settings[key] === "string" ? (settings[key] as string) : "");
  return new CalibreHandoffClient(http, {
    url: str("url"), username: str("username"), password: str("password"), libraryId: str("libraryId"),
  });
}

/**
 * Hand the current ebook files to Calibre. Every file is checked (type, link, size) before the
 * first request, so one oversized book refuses the whole batch and a retry never re-uploads.
 */
export async function deliverCalibreHandoff(
  deps: { db: Db; http: HttpRequester; send: <T>(work: () => Promise<T>) => Promise<T> },
  integrationId: string,
  settings: Record<string, unknown>,
  files: readonly string[]
): Promise<CalibreHandoffOutcome | null> {
  const books = files.filter(isCalibreBook);
  if (books.length === 0) return null;
  const maxBytes = calibreSizeCap(settings.maxSizeMiB);
  const client = calibreClient(deps.http, settings);
  const run = async () => {
    for (const book of books) {
      const stat = await lstat(book);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${path.basename(book)} is not a regular file; Calibre handoff refused`);
      if (stat.size > maxBytes) throw new Error(tooLarge(book, stat.size, maxBytes));
    }
    const library = await client.library();
    const results: CalibreAddResult[] = [];
    let job = 0;
    for (const book of books)
      results.push(await client.addBook(library, path.basename(book), await readBookForHandoff(book, maxBytes), ++job));
    return { library: library.name, results };
  };
  const done = await deps.send(() =>
    timedScan(deps.db, integrationId, "targeted", run, ({ library, results }) => {
      const added = results.filter((result) => result.status === "added").length;
      const duplicates = results.length - added;
      return [library, `${added} added`, ...(duplicates ? [`${duplicates} already in Calibre`] : [])].join(" · ");
    })
  );
  const added = done.results.filter((result) => result.status === "added").length;
  return { status: "handed-off", library: done.library, added, duplicates: done.results.length - added };
}
