import { lstat } from "node:fs/promises";
import { z } from "zod";
import type { Db, FileAssetsTable } from "@mediarr/database";
import {
  inspectEpubDocumentFacts,
  unknownBookDocumentFacts,
  type BookDocumentFacts,
} from "@mediarr/books";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type RegisteredRoot,
} from "@mediarr/storage";
import { inspectBookPdfFacts } from "./bookPdfFacts.js";
import { ADULT_ROOT_ID } from "./adultScope.js";

const factsSchema = z.object({
  status: z.enum(["verified", "unknown"]),
  format: z.enum(["epub", "pdf"]).nullable(),
  pageCount: z.number().int().positive().max(10_000_000).nullable(),
  pageCountSource: z.enum(["pdf-page-tree", "epub-page-list", "epub-ncx-page-list"]).nullable(),
  drm: z.object({
    status: z.enum(["detected", "clear", "unknown"]),
    evidence: z
      .enum([
        "pdf-password-required",
        "pdf-encryption-filter",
        "pdf-no-encryption-filter",
        "epub-resource-encryption",
        "epub-no-resource-encryption",
        "epub-font-obfuscation-only",
      ])
      .nullable(),
  }),
  checkedAt: z.string().datetime().nullable(),
  reason: z
    .string()
    .regex(/^[a-z0-9-]{1,100}$/)
    .nullable(),
});
const validFactsSchema = factsSchema.refine((facts) => {
  if (facts.status === "unknown")
    return (
      facts.drm.status === "unknown" &&
      facts.drm.evidence === null &&
      facts.pageCount === null &&
      facts.pageCountSource === null
    );
  if (
    !facts.format ||
    !facts.checkedAt ||
    (facts.pageCount === null) !== (facts.pageCountSource === null)
  )
    return false;
  if (
    facts.pageCountSource &&
    (facts.format === "pdf") !== (facts.pageCountSource === "pdf-page-tree")
  )
    return false;
  if (facts.drm.status === "unknown") return facts.drm.evidence === null;
  const expected =
    facts.drm.status === "clear"
      ? facts.format === "pdf"
        ? ["pdf-no-encryption-filter"]
        : ["epub-no-resource-encryption", "epub-font-obfuscation-only"]
      : facts.format === "pdf"
        ? ["pdf-password-required", "pdf-encryption-filter"]
        : ["epub-resource-encryption"];
  return facts.drm.evidence !== null && expected.includes(facts.drm.evidence);
});
const receiptSchema = z
  .object({
    version: z.literal(1),
    facts: validFactsSchema,
    binding: z.object({
      id: z.string(),
      editionId: z.string(),
      format: z.enum(["epub", "pdf"]),
      path: z.string(),
      deviceId: z.string(),
      inode: z.string(),
      sizeBytes: z.number().int().nonnegative(),
      mtime: z.string(),
    }),
    source: z.object({
      dev: z.string(),
      ino: z.string(),
      size: z.string(),
      mtimeNs: z.string(),
      ctimeNs: z.string(),
    }),
  })
  .refine((receipt) => receipt.facts.format === receipt.binding.format);
type Receipt = z.infer<typeof receiptSchema>;
type State = {
  file: FileAssetsTable;
  bindings: { edition_id: string; format: string; kind: string }[];
  claims: {
    owner_ref: string;
    path: string;
    device_id: string;
    inode: string;
    size_bytes: number;
  }[];
};
type Dependencies = {
  roots: () => RegisteredRoot[];
  signal?: AbortSignal;
  assertActive: (db?: Db) => Promise<void>;
};
const empty = (reason = "document-not-analyzed") => unknownBookDocumentFacts(null, reason);
function unavailable(): never {
  throw new Error("Book document source identity or ownership changed.");
}
function parseObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return {};
  if (raw.length > 1024 * 1024) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
/** The persisted source receipt is internal; clients receive only the freshly proved projection. */
export function publicBookMediaInfo(raw: string | null): string | null {
  if (raw === null) return null;
  const value = parseObject(raw);
  if (!value) return null;
  const { documentFacts: _receipt, ...rest } = value;
  return JSON.stringify(rest);
}
async function states(db: Db, ids: string[]): Promise<Map<string, State>> {
  const result = new Map<string, State>();
  if (!ids.length) return result;
  const [files, bindings, claims] = await Promise.all([
    db.selectFrom("file_assets").selectAll().where("id", "in", ids).execute(),
    db
      .selectFrom("edition_format_assets as a")
      .innerJoin("book_editions as e", "e.id", "a.edition_id")
      .select(["a.file_asset_id", "a.edition_id", "a.format", "e.kind"])
      .where("a.file_asset_id", "in", ids)
      .limit(1001)
      .execute(),
    db
      .selectFrom("ownership_claims as c")
      .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
      .select(["c.owner_ref", "c.path", "p.device_id", "p.inode", "p.size_bytes"])
      .where("c.owner_kind", "=", "library")
      .where("c.active", "=", 1)
      .where("c.owner_ref", "in", ids)
      .limit(1001)
      .execute(),
  ]);
  if (bindings.length > 1000 || claims.length > 1000) return result;
  for (const file of files)
    result.set(file.id, {
      file,
      bindings: bindings.filter((binding) => binding.file_asset_id === file.id),
      claims: claims.filter((claim) => claim.owner_ref === file.id),
    });
  return result;
}
function binding(state: State): Receipt["binding"] {
  const { file } = state;
  const b = state.bindings;
  if (
    b.length !== 1 ||
    b[0]!.kind !== "ebook" ||
    !["epub", "pdf"].includes(b[0]!.format) ||
    file.missing_since !== null ||
    !file.device_id ||
    !file.inode ||
    !file.mtime ||
    (file.post_processing_until !== null &&
      (!Number.isFinite(Date.parse(file.post_processing_until)) ||
        Date.parse(file.post_processing_until) > Date.now()))
  )
    unavailable();
  if (!Number.isSafeInteger(Number(file.size_bytes)) || Number(file.size_bytes) < 0) unavailable();
  if (
    state.claims.length !== 1 ||
    state.claims[0]!.path !== file.path ||
    state.claims[0]!.device_id !== file.device_id ||
    state.claims[0]!.inode !== file.inode ||
    Number(state.claims[0]!.size_bytes) !== Number(file.size_bytes)
  )
    unavailable();
  const format = b[0]!.format;
  if (format !== "epub" && format !== "pdf") unavailable();
  return {
    id: file.id,
    editionId: b[0]!.edition_id,
    format,
    path: file.path,
    deviceId: file.device_id,
    inode: file.inode,
    sizeBytes: Number(file.size_bytes),
    mtime: file.mtime,
  };
}
async function sourceProof(
  bound: Receipt["binding"],
  roots: RegisteredRoot[]
): Promise<Receipt["source"]> {
  const current = await containPath(
    bound.path,
    roots.filter((root) => root.kind === "library" && root.domain === "book")
  );
  for (const privateRoot of roots.filter(
    (root) => root.domain === "adult" || root.id === ADULT_ROOT_ID
  ))
    if (isWithin(await realPathAllowingMissing(privateRoot.path), current.realPath)) unavailable();
  const stat = await lstat(bound.path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    String(stat.dev) !== bound.deviceId ||
    String(stat.ino) !== bound.inode ||
    Number(stat.size) !== bound.sizeBytes ||
    new Date(Number(stat.mtimeMs)).toISOString() !== bound.mtime
  )
    unavailable();
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  };
}
/** Existing governed media.analyze calls this before ffprobe. No new scheduler or GET byte reads. */
export async function analyzeBookDocumentFile(
  db: Db,
  target: { id: string; path: string },
  dependencies: Dependencies
): Promise<{ handled: boolean; analyzed: boolean }> {
  const initial = (await states(db, [target.id])).get(target.id);
  if (
    !initial ||
    !initial.bindings.some(
      (entry) => entry.kind === "ebook" && ["epub", "pdf"].includes(entry.format)
    )
  )
    return { handled: false, analyzed: false };
  dependencies.signal?.throwIfAborted();
  await dependencies.assertActive();
  const bound = binding(initial);
  if (bound.path !== target.path) unavailable();
  const previous = parseObject(initial.file.media_info);
  if (!previous) unavailable();
  const rootRevision = JSON.stringify(dependencies.roots());
  const before = await sourceProof(bound, dependencies.roots());
  const facts =
    bound.format === "epub"
      ? await inspectEpubDocumentFacts(bound.path, dependencies.signal)
      : await inspectBookPdfFacts(bound.path, dependencies.signal);
  const after = await sourceProof(bound, dependencies.roots());
  if (
    JSON.stringify(before) !== JSON.stringify(after) ||
    rootRevision !== JSON.stringify(dependencies.roots())
  )
    unavailable();
  const receipt: Receipt = { version: 1, facts, binding: bound, source: after };
  dependencies.signal?.throwIfAborted();
  await dependencies.assertActive();
  await db.transaction().execute(async (trx) => {
    const current = (await states(trx, [target.id])).get(target.id);
    if (
      !current ||
      JSON.stringify(binding(current)) !== JSON.stringify(bound) ||
      current.file.media_info !== initial.file.media_info ||
      rootRevision !== JSON.stringify(dependencies.roots())
    )
      unavailable();
    await dependencies.assertActive(trx);
    dependencies.signal?.throwIfAborted();
    if (JSON.stringify(await sourceProof(bound, dependencies.roots())) !== JSON.stringify(after))
      unavailable();
    const persisted = await trx
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify({ ...previous, documentFacts: receipt }) })
      .where("id", "=", target.id)
      .where("path", "=", bound.path)
      .where("media_info", initial.file.media_info === null ? "is" : "=", initial.file.media_info)
      .executeTakeFirst();
    if (Number(persisted.numUpdatedRows) !== 1) unavailable();
    await dependencies.assertActive(trx);
    dependencies.signal?.throwIfAborted();
  });
  return { handled: true, analyzed: true };
}

/** Bounded current metadata/ownership reproof; never opens document bytes or invokes a parser. */
export async function projectBookDocumentFacts(
  db: Db,
  files: readonly (Pick<
    FileAssetsTable,
    "id" | "path" | "size_bytes" | "mtime" | "device_id" | "inode" | "missing_since"
  > & { editionId?: string; format?: string })[],
  roots: () => RegisteredRoot[]
): Promise<Map<string, BookDocumentFacts>> {
  const result = new Map(files.map((file) => [file.id, empty("document-projection-budget")]));
  const ids = [...new Set(files.map((file) => file.id))].slice(0, 100);
  const current = await states(db, ids);
  const revision = JSON.stringify(roots());
  for (const id of ids) {
    const state = current.get(id);
    if (!state) {
      result.set(id, empty("document-source-unavailable"));
      continue;
    }
    const raw = parseObject(state.file.media_info);
    const parsed = receiptSchema.safeParse(raw?.documentFacts);
    if (!parsed.success) {
      result.set(id, empty());
      continue;
    }
    try {
      const bound = binding(state);
      const selected = files.filter((file) => file.id === id);
      if (
        selected.some(
          (file) =>
            file.path !== bound.path ||
            Number(file.size_bytes) !== bound.sizeBytes ||
            file.mtime !== bound.mtime ||
            file.device_id !== bound.deviceId ||
            file.inode !== bound.inode ||
            file.missing_since !== null ||
            (file.editionId !== undefined && file.editionId !== bound.editionId) ||
            (file.format !== undefined && file.format !== bound.format)
        )
      )
        unavailable();
      if (
        JSON.stringify(bound) !== JSON.stringify(parsed.data.binding) ||
        JSON.stringify(await sourceProof(bound, roots())) !== JSON.stringify(parsed.data.source)
      )
        unavailable();
      result.set(id, parsed.data.facts);
    } catch {
      result.set(id, empty("document-source-changed"));
    }
  }
  const final = await states(db, ids);
  for (const id of ids)
    if (JSON.stringify(final.get(id)) !== JSON.stringify(current.get(id)))
      result.set(id, empty("document-source-changed"));
  if (JSON.stringify(roots()) !== revision)
    return new Map(files.map((file) => [file.id, empty("document-root-scope-changed")]));
  return result;
}
