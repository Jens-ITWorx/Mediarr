import path from "node:path";
import { nowIso, type Db } from "@mediarr/database";
import {
  detectArchiveFormat,
  readComicInfo,
  validateArchive,
  type ArchiveFormat,
  type RarExtractor,
} from "./archive.js";
import type { ComicInfo } from "./comicinfo.js";
import { ComicRepository } from "./repository.js";

/**
 * Existing-library import for comics: scan a CBZ/CBR, validate its integrity, and derive the
 * series + issue identity from EMBEDDED ComicInfo.xml (preferred) or the FILENAME (fallback). This
 * works with NO provider — ComicVine can enrich later. Import composes with the identity graph and
 * the comic repository; it does not introduce a comics-specific import engine.
 */

export interface ComicScanResult {
  filePath: string;
  format: ArchiveFormat;
  ok: boolean;
  inspected: boolean;
  imageCount: number;
  hasComicInfo: boolean;
  comicInfo: ComicInfo | null;
  series: string | null;
  startYear: number | null;
  issueIdentifier: string | null;
  publisher: string | null;
  source: "comicinfo" | "filename" | "none";
  issues: string[];
}

/** Parses a comic filename into series + issue identifier when ComicInfo is absent. */
export function parseComicFilename(
  fileName: string
): { series: string; issueIdentifier: string; year: number | null } | null {
  const base = fileName.replace(/\.(cbz|cbr|zip|rar)$/i, "").trim();
  // "Series Name (2011) 012", "Series Name #12", "Series Name 012", "Series Name v2 #3"
  const yearMatch = /\((\d{4})\)/.exec(base);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const cleaned = base
    .replace(/\(\d{4}\)/, "")
    .replace(/\bv\d+\b/i, "")
    .trim();
  // trailing issue token: "#12", "012", "1.5", "-1", "Annual 1"
  const m =
    /^(.*?)(?:[\s_]+|#\s*)(?:#\s*)?((?:annual|special|one[- ]?shot)\s*)?(-?\d+(?:\.\d+)?|annual|special)?\s*$/i.exec(
      cleaned
    );
  if (!m || !m[1]) return null;
  const series = m[1].replace(/[\s_-]+$/, "").trim();
  const prefix = (m[2] ?? "").trim();
  // strip zero-padding from a plain integer issue number ("012" -> "12"); keep decimals/negatives
  const rawNum = (m[3] ?? "").trim();
  const num = /^-?\d+$/.test(rawNum) ? String(Number(rawNum)) : rawNum;
  const issueIdentifier = [prefix, num].filter(Boolean).join(" ").trim();
  if (!series || !issueIdentifier) return null;
  return { series, issueIdentifier, year };
}

/** Scans a single comic archive: integrity + metadata (ComicInfo preferred, filename fallback). */
export async function scanComicFile(
  filePath: string,
  rar?: RarExtractor
): Promise<ComicScanResult> {
  const format = detectArchiveFormat(filePath);
  const integrity = await validateArchive(filePath, rar);
  const comicInfo = integrity.ok ? await readComicInfo(filePath, rar).catch(() => null) : null;

  let series: string | null = null;
  let issueIdentifier: string | null = null;
  let startYear: number | null = null;
  let publisher: string | null = null;
  let source: ComicScanResult["source"] = "none";

  if (comicInfo?.series) {
    series = comicInfo.series;
    issueIdentifier = comicInfo.number?.trim() || null;
    startYear =
      comicInfo.volume && comicInfo.volume > 1900 ? comicInfo.volume : (comicInfo.year ?? null);
    publisher = comicInfo.publisher ?? null;
    source = "comicinfo";
  } else {
    const fromName = parseComicFilename(path.basename(filePath));
    if (fromName) {
      series = fromName.series;
      issueIdentifier = fromName.issueIdentifier;
      startYear = fromName.year;
      source = "filename";
    }
  }

  return {
    filePath,
    format,
    ok: integrity.ok,
    inspected: integrity.inspected,
    imageCount: integrity.imageCount,
    hasComicInfo: integrity.hasComicInfo,
    comicInfo,
    series,
    startYear,
    issueIdentifier,
    publisher,
    source,
    issues: integrity.issues,
  };
}

export interface ImportedComic {
  seriesIdentityId: string;
  issueIdentityId: string;
  created: boolean;
}

/**
 * Imports a scanned comic into the domain: find-or-create the series, upsert the issue, and link
 * the file asset. Requires the file to already be a registered file_asset (produced by the normal
 * import/journal path). Returns null when the scan could not identify a series/issue.
 */
export async function importScannedComic(
  db: Db,
  scan: ComicScanResult,
  fileAssetId: string
): Promise<ImportedComic | null> {
  if (!scan.ok || !scan.series || !scan.issueIdentifier) return null;
  if (db.isTransaction) return importInto(db, scan, fileAssetId);
  try {
    return await db.transaction().execute((tx) => importInto(tx, scan, fileAssetId));
  } catch (error) {
    if (error instanceof ComicScanConflict) return null;
    throw error;
  }
}

class ComicScanConflict extends Error {}

async function importInto(db: Db, scan: ComicScanResult, fileAssetId: string): Promise<ImportedComic> {
  const repo = new ComicRepository(db);
  const existingSeries = await repo.findSeriesByTitle(scan.series!, scan.startYear);
  const seriesId =
    existingSeries ??
    (await repo.createSeries({
      title: scan.series!,
      startYear: scan.startYear,
      publisher: scan.publisher,
    }));
  const [existing, other] = await repo.matchingIssues(seriesId, scan.issueIdentifier!);
  if (other) throw new ComicScanConflict("Comic issue identity is ambiguous; review required");
  if (existing?.file_asset_id && existing.file_asset_id !== fileAssetId)
    throw new ComicScanConflict("Comic issue already has another file; review required");
  // Re-observation never overwrites manual issue metadata. A conflicting file cannot replace the
  // canonical attachment, even when two scans race after the initial read.
  const issueId = existing?.identity_id ?? await repo.upsertIssue(seriesId, {
    issueIdentifier: scan.issueIdentifier!,
    ...(scan.comicInfo?.title ? { title: scan.comicInfo.title } : {}),
    ...(scan.comicInfo?.summary ? { description: scan.comicInfo.summary } : {}),
  }, "insert");
  const declared = scan.comicInfo?.pageCount;
  const observed = scan.inspected ? scan.imageCount : null;
  const linked = await db.updateTable("comic_issues").set({
    file_asset_id: fileAssetId,
    wanted: 0,
    detected_archive_format:
      scan.inspected && (scan.format === "cbz" || scan.format === "cbr") ? scan.format : null,
    observed_page_count: observed,
    observed_page_count_source: observed === null ? null : "archive-image-entry-inspection",
    declared_page_count: Number.isInteger(declared) && declared! >= 0 ? declared! : null,
    declared_page_count_source:
      Number.isInteger(declared) && declared! >= 0 ? "comicinfo-page-count" : null,
    updated_at: nowIso(),
  }).where("identity_id", "=", issueId)
    .where((eb) => eb.or([eb("file_asset_id", "is", null), eb("file_asset_id", "=", fileAssetId)]))
    .executeTakeFirst();
  if (Number(linked.numUpdatedRows ?? 0n) !== 1)
    throw new ComicScanConflict("Comic issue attachment changed during the scan; review required");
  await repo.releaseMylarHold(issueId);
  return { seriesIdentityId: seriesId, issueIdentityId: issueId, created: existingSeries === null };
}
