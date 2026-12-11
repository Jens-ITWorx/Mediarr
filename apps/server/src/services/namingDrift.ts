import type { Db } from "@mediarr/database";
import { RenamePreviewService, type RenamePreviewResult } from "./renamePreview.js";
import type { Runtime } from "./runtime.js";

const PAGE = 100;
/** A page stops after this many files, so one request stays bounded on slow network shares. */
const FILE_BUDGET = 1000;
const SAMPLE = 25;

export interface NamingDriftPage {
  version: 1;
  itemsScanned: number;
  filesScanned: number;
  /** files whose current path differs from what the saved templates produce */
  drifted: number;
  /** files the rename projection cannot place safely (collisions, ambiguous mappings) */
  needsReview: number;
  /** items with more files than one projection covers: their counts are a lower bound */
  truncatedItems: number;
  /** items whose projection failed (reported, never blocking the scan) */
  failedItems: number;
  sample: { resourceRef: string; currentPath: string; proposedPath: string | null }[];
  /** opaque cursor for the next page, null when the library was scanned to the end */
  nextCursor: string | null;
}

/**
 * Naming drift (master TODO 339): Movie and Series files whose paths no longer match the saved
 * naming templates, from the same projection the per-item rename review uses. Read-only and paged
 * (movies first, then series), so a large library is checked in bounded steps; fixing drift goes
 * through the reviewed per-item rename.
 */
export async function findNamingDrift(
  db: Db,
  runtime: Runtime,
  cursor: string | null
): Promise<NamingDriftPage> {
  const parsed = /^(movie|series):([0-9a-f-]{36})$/.exec(cursor ?? "");
  const kind = parsed ? (parsed[1] as "movie" | "series") : "movie";
  const after = parsed ? parsed[2]! : null;
  let refs: string[] = [];
  let nextCursor: string | null = null;
  for (const table of kind === "movie" ? (["movies", "series"] as const) : (["series"] as const)) {
    const prefix = table === "movies" ? "movie" : "series";
    let query = db
      .selectFrom(table)
      .select("identity_id")
      .orderBy("identity_id")
      .limit(PAGE - refs.length + 1);
    if (after && prefix === kind) query = query.where("identity_id", ">", after);
    const rows = await query.execute();
    const take = rows.slice(0, PAGE - refs.length);
    refs = [...refs, ...take.map((row) => `${prefix}:${row.identity_id}`)];
    if (rows.length > take.length) {
      nextCursor = refs.at(-1) ?? null;
      break;
    }
    if (refs.length >= PAGE) {
      nextCursor = refs.at(-1) ?? null;
      break;
    }
  }
  const previews = new RenamePreviewService(db, runtime);
  const page: NamingDriftPage = {
    version: 1,
    itemsScanned: 0,
    filesScanned: 0,
    drifted: 0,
    needsReview: 0,
    truncatedItems: 0,
    failedItems: 0,
    sample: [],
    nextCursor,
  };
  for (const resourceRef of refs) {
    if (page.filesScanned >= FILE_BUDGET) {
      // Resume after the last item actually checked.
      page.nextCursor = refs[page.itemsScanned - 1] ?? null;
      break;
    }
    page.itemsScanned++;
    let preview: RenamePreviewResult | null;
    try {
      preview = (await previews.preview(resourceRef)) as RenamePreviewResult | null;
    } catch {
      page.failedItems++;
      continue;
    }
    if (!preview) continue;
    if (preview.truncated) page.truncatedItems++;
    for (const row of preview.rows) {
      page.filesScanned++;
      if (row.status === "needs_review") page.needsReview++;
      if (row.status !== "ready") continue;
      page.drifted++;
      if (page.sample.length < SAMPLE)
        page.sample.push({
          resourceRef,
          currentPath: row.currentPath,
          proposedPath: row.proposedPath,
        });
    }
  }
  return page;
}
