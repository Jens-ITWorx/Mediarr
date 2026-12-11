import fsp from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";
import { BookRepository } from "@mediarr/domain";
import { containExistingPath, type ImportPolicy } from "@mediarr/storage";
import type { DesiredFormat } from "./acquire.js";
import { BookImporter } from "./import.js";
import { identifyBook } from "./identify.js";
import { BookMonitoringService } from "./monitoring.js";
import { detectBookConflicts, type BookConflict } from "./conflicts.js";
import type { AuthorizeBookFulfillment } from "./fulfillment.js";

/**
 * Completed-download → canonical Books mapping (§6).
 *
 * This is the domain half of the ONE acquisition pipeline: the orchestrator has already dispatched,
 * polled and (when the release was an archive) unpacked. Here the payload is identified from its
 * BYTES, checked against the format the acquisition actually intended, imported through the shared
 * File Operation Journal, and linked to the canonical Edition.
 *
 * The intended format is passed in — never re-derived from the downloaded filename. A release that
 * advertised nothing, or advertised EPUB and shipped a PDF, must fail rather than quietly fulfil a
 * target it does not satisfy.
 */

export interface BookGrabImportOptions {
  outputPath: string;
  sourceRoot: string;
  resourceRef: string;
  /** the format this grab was dispatched to satisfy, carried durably from the target */
  intendedFormat: DesiredFormat;
  libraryRoot: string;
  importPolicy: ImportPolicy;
  preserveSource: boolean;
  authorizeWrite?: (() => Promise<EffectCapability | null>) | undefined;
  authorizeMetadata?: AuthorizeBookFulfillment | undefined;
  grabId?: string | undefined;
  jobId?: string | undefined;
  /** below this, identification is too weak to file automatically */
  minConfidence?: number;
  /**
   * Partial takeover (ledger #218): the destination must stay inside the reviewed scope. Called
   * before the File Operation Journal is written and at every journal step.
   */
  verifyTarget?: ((targetPath: string) => Promise<boolean>) | undefined;
  /** Partial takeover: the import maps to exactly this resource; refusal places nothing. */
  verifyImportResources?: ((resourceRefs: string[]) => Promise<boolean>) | undefined;
  /**
   * Schedule governed provider enrichment after canonical identity exists. This is deliberately a
   * callback: the Books package must not bypass the runtime's provider governor, cache or durable
   * Job Engine. Scheduling failure is non-blocking because the imported file remains primary truth.
   */
  enqueueEnrichment?: (input: {
    workIdentityId: string;
    title: string;
    year: number | null;
  }) => Promise<void>;
}

export interface BookGrabImportResult {
  planId: string | null;
  status: "imported" | "failed";
  reason: string | null;
  importedFiles: string[];
  editionId: string | null;
  format: DesiredFormat | null;
  /** named, actionable conflicts — never a bare "import failed" (§5) */
  conflicts: BookConflict[];
}

const BOOK_EXTENSIONS = new Set([".epub", ".pdf", ".azw3", ".azw", ".mobi"]);

/** Every plausible book file in the payload; extension is a filter here, never the verdict. */
export async function collectBookFiles(rootPath: string): Promise<string[]> {
  const stat = await fsp.lstat(rootPath).catch(() => null);
  if (!stat) return [];
  if (stat.isFile()) {
    return BOOK_EXTENSIONS.has(path.extname(rootPath).toLowerCase()) ? [rootPath] : [];
  }
  if (!stat.isDirectory()) return [];
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5 || out.length >= 500) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && BOOK_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        out.push(full);
      }
    }
  };
  await walk(rootPath, 0);
  return out;
}

export async function importBookGrabFiles(
  db: Db,
  opts: BookGrabImportOptions
): Promise<BookGrabImportResult> {
  const empty = {
    planId: null,
    importedFiles: [],
    editionId: null,
    format: null,
    conflicts: [] as BookConflict[],
  };

  const discovered = await collectBookFiles(opts.outputPath);
  const candidates = (
    await Promise.all(
      discovered.map((candidate) => containExistingPath(opts.sourceRoot, candidate))
    )
  ).filter((candidate): candidate is string => candidate !== null);
  if (candidates.length === 0) {
    return { status: "failed", reason: "no book files at the completed download path", ...empty };
  }

  // Choose the candidate whose REAL format is the one this acquisition intended. A release may ship
  // several formats; picking by extension would let a mislabelled file satisfy the wrong target.
  const identified = await Promise.all(candidates.map((c) => identifyBook(c)));
  const match = identified.find((t) => t.format === opts.intendedFormat);
  if (!match) {
    const seen = [...new Set(identified.map((t) => t.format))].join(", ") || "none";
    // §5 — say WHICH problem this is. "Wanted EPUB, got PDF" and "the file is corrupt" have
    // completely different remedies, and a generic failure hides that from the operator.
    const conflicts = detectBookConflicts({
      truth: identified[0] ?? null,
      intendedFormat: opts.intendedFormat,
    });
    return {
      status: "failed",
      reason: `payload contains no ${opts.intendedFormat} (real formats present: ${seen})`,
      ...empty,
      conflicts,
    };
  }

  const resolved = await resolveTargetEdition(db, opts.resourceRef);
  if (!resolved) {
    return { status: "failed", reason: `unknown book target ${opts.resourceRef}`, ...empty };
  }
  if (opts.verifyImportResources && !(await opts.verifyImportResources([opts.resourceRef]))) {
    return {
      status: "failed",
      reason: `book target ${opts.resourceRef} is outside the current import scope`,
      ...empty,
    };
  }

  // Acquisition already knows WHICH work it dispatched for, so that identity is handed to the
  // importer rather than re-derived from the downloaded filename. A PDF carries no metadata and a
  // release filename may carry none either; guessing there would be strictly worse information.
  const identity = await bookSearchIdentity(db, opts.resourceRef);
  if (!identity?.author) {
    return {
      status: "failed",
      reason: `book target ${opts.resourceRef} has no author on record to file under`,
      ...empty,
    };
  }

  const importer = new BookImporter(db, {
    libraryRoot: opts.libraryRoot,
    importPolicy: opts.importPolicy,
    preserveSource: opts.preserveSource,
    ...(opts.authorizeWrite ? { authorizeWrite: opts.authorizeWrite } : {}),
    ...(opts.authorizeMetadata ? { authorizeMetadata: opts.authorizeMetadata } : {}),
    ...(opts.minConfidence !== undefined ? { minConfidence: opts.minConfidence } : {}),
    ...(opts.verifyTarget ? { verifyTarget: opts.verifyTarget } : {}),
  });

  const result = await importer.import(match.path, {
    ...resolved,
    provenance: opts.grabId ? {
      kind: "grab", grabId: opts.grabId, resourceRef: opts.resourceRef, jobId: opts.jobId ?? null,
    } : { kind: "direct" },
    canonical: {
      author: identity.author,
      title: identity.title,
      ...(identity.language ? { language: identity.language } : {}),
    },
  });
  if (result.status !== "imported") {
    return { status: "failed", reason: result.reason, ...empty,
      planId: result.importPlanId ?? null, conflicts: result.conflicts ?? [] };
  }

  // fulfilment is re-derived from disk, so the wanted state can never drift from reality
  if (!resolved.editionId) await new BookMonitoringService(db).recompute(resolved.workIdentityId!);

  const edition = await db
    .selectFrom("edition_format_assets")
    .select(["edition_id"])
    .where("file_asset_id", "=", result.fileAssetId!)
    .executeTakeFirst();

  // Enrichment is the final hand-off after the canonical Edition, file link and derived fulfilment
  // state all exist. It runs through the caller's governed durable background path. A provider
  // outage or queue-admission problem must never invalidate this already successful file import;
  // the next refresh can retry from cache/upstream.
  if (opts.enqueueEnrichment) {
    await opts
      .enqueueEnrichment({
        workIdentityId: identity.workIdentityId,
        title: identity.title,
        year: identity.year,
      })
      .catch(() => undefined);
  }

  return {
    status: "imported",
    planId: result.importPlanId ?? null,
    reason: null,
    importedFiles: [result.targetPath!],
    editionId: edition?.edition_id ?? null,
    format: opts.intendedFormat,
    // a successful import can still carry NON-blocking findings (sources disagreeing about the
    // book's own metadata); they are reported rather than dropped on the floor.
    conflicts: detectBookConflicts({
      truth: match,
      intendedFormat: opts.intendedFormat,
      ...(result.metadata ? { metadata: result.metadata.resolved } : {}),
    }),
  };
}

/** Resolve a book resourceRef into the import target (a pinned edition, or the work). */
async function resolveTargetEdition(
  db: Db,
  resourceRef: string
): Promise<{ editionId?: string; workIdentityId?: string } | null> {
  const [kind, ...rest] = resourceRef.split(":");
  const id = rest.join(":");
  if (kind === "book-edition") {
    const edition = await db
      .selectFrom("book_editions")
      .select(["id", "work_identity_id"])
      .where("id", "=", id)
      .executeTakeFirst();
    return edition ? { editionId: edition.id, workIdentityId: edition.work_identity_id } : null;
  }
  if (kind === "book-work") {
    const work = await db
      .selectFrom("works")
      .select(["identity_id"])
      .where("identity_id", "=", id)
      .executeTakeFirst();
    return work ? { workIdentityId: work.identity_id } : null;
  }
  return null;
}

/** The canonical author/title/isbn evidence a book target searches with. */
export async function bookSearchIdentity(
  db: Db,
  resourceRef: string
): Promise<{
  workIdentityId: string;
  title: string;
  author: string | null;
  isbn: string | null;
  year: number | null;
  language: string | null;
  editionId: string | null;
} | null> {
  const [kind, ...rest] = resourceRef.split(":");
  const id = rest.join(":");
  const books = new BookRepository(db);
  void books;

  let workId: string | null = null;
  let editionId: string | null = null;
  let isbn: string | null = null;
  let language: string | null = null;

  if (kind === "book-edition") {
    const edition = await db
      .selectFrom("book_editions")
      .select(["id", "work_identity_id", "isbn", "language"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!edition) return null;
    workId = edition.work_identity_id;
    editionId = edition.id;
    isbn = edition.isbn;
    language = edition.language;
  } else if (kind === "book-work") {
    workId = id;
  } else {
    return null;
  }

  const work = await db
    .selectFrom("works")
    .leftJoin("authors", "authors.identity_id", "works.author_identity_id")
    .select([
      "works.identity_id as identity_id",
      "works.title as title",
      "works.first_published_year as year",
      "authors.name as author_name",
    ])
    .where("works.identity_id", "=", workId)
    .executeTakeFirst();
  if (!work) return null;

  return {
    workIdentityId: work.identity_id,
    title: work.title,
    author: work.author_name ?? null,
    isbn,
    year: work.year ?? null,
    language,
    editionId,
  };
}
