import path from "node:path";
import { open } from "node:fs/promises";
import type { Db } from "@mediarr/database";
import { ComicRepository, comicVineSeriesTargets, parseComicInfo, type ComicInfo } from "@mediarr/comics";
import { readCvinfoVolume } from "./comicAdoption.js";
import { planZipArchive, readZipArchiveEntryBounded } from "@mediarr/storage";

export interface ComicEvidence {
  path: string;
  format: "cbz" | "cbr";
  series: string;
  startYear: number | null;
  comicVineVolume?: string;
  issueIdentifier: string;
  comicInfo: ComicInfo | null;
  source: "comicinfo" | "filename";
  integrity: "not-verified";
}

const budget = {
  maxArchives: 1,
  maxEntries: 5_000,
  maxTotalUncompressedBytes: 4 * 1024 ** 3,
  maxEntryUncompressedBytes: 128 * 1024 ** 2,
  maxCompressionRatio: 200,
  maxRecursionDepth: 0,
  compressionRatioFloorBytes: 64 * 1024,
};

// Bound the directory before the shared ZIP planner allocates its entry list. ZIP64
// and oversized directories are left for review, rather than read without a ceiling.
async function inspectHeader(filePath: string): Promise<"cbz" | "cbr" | null> {
  const file = await open(filePath, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 8) return null;
    const header = Buffer.alloc(8);
    await file.read(header, 0, 8, 0);
    if (
      header.subarray(0, 7).equals(Buffer.from([82, 97, 114, 33, 26, 7, 0])) ||
      header.equals(Buffer.from([82, 97, 114, 33, 26, 7, 1, 0]))
    )
      return "cbr";
    if (header.readUInt32LE(0) !== 0x04034b50) return null;
    const tail = Buffer.alloc(Math.min(stat.size, 65_557));
    await file.read(tail, 0, tail.length, stat.size - tail.length);
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== 0x06054b50 || i + 22 + tail.readUInt16LE(i + 20) !== tail.length)
        continue;
      const entries = tail.readUInt16LE(i + 10);
      const bytes = tail.readUInt32LE(i + 12);
      const offset = tail.readUInt32LE(i + 16);
      if (
        tail.readUInt16LE(i + 4) !== 0 ||
        tail.readUInt16LE(i + 6) !== 0 ||
        tail.readUInt16LE(i + 8) !== entries ||
        entries === 0 ||
        entries > budget.maxEntries ||
        bytes > 4 * 1024 ** 2 ||
        offset + bytes > stat.size - tail.length + i
      )
        return null;
      return "cbz";
    }
    return null;
  } finally {
    await file.close();
  }
}

function normalizedTitle(value: string): string {
  return value.toLocaleLowerCase("en").replace(/\s+/g, " ").trim();
}

function parentYear(filePath: string, series: string): number | null {
  const match = /^(.*?)\s*\((\d{4})\)$/.exec(path.basename(path.dirname(filePath)));
  return match && normalizedTitle(match[1]!) === normalizedTitle(series) ? Number(match[2]) : null;
}

function filenameIdentity(filePath: string): { series: string; issueIdentifier: string } | null {
  let name = path
    .basename(filePath)
    .replace(/\.(cbz|cbr)$/i, "")
    .trim();
  // Release metadata is suffix evidence, never a series start year.
  name = name.replace(/(?:\s*\([^()]*\)|\s*\[[^\[\]]*\])+\s*$/, "").trim();
  // Explicit separators distinguish the issue from the following title. More than
  // three fields (or a numeric title) is ambiguous and must stay in review.
  const fields = name.split(/\s+-\s+/);
  if (fields.length > 2) {
    if (
      fields.length !== 3 ||
      !fields[0]?.trim() ||
      !fields[2]?.trim() ||
      /^\d+(?:\.\d+)?$/.test(fields[2].trim())
    )
      return null;
    const token = /^(?:#\s*)?(-?\d+(?:\.\d+)?(?:\.[A-Za-z][A-Za-z0-9]*)?)$/.exec(fields[1]!.trim());
    if (!token || (/^\d{4}$/.test(token[1]!) && Number(token[1]) >= 1900)) return null;
    return { series: fields[0].trim(), issueIdentifier: normalizeFilenameIssue(token[1]!) };
  }
  const match =
    /^(.*?)\s+(?:#\s*)?((?:(?:annual|special)\s+)?-?\d+(?:\.\d+)?(?:\.[A-Za-z][A-Za-z0-9]*)?)$/i.exec(
      name
    );
  if (!match) return null;
  const series = match[1]!.replace(/\s*\(\d{4}\)\s*$/, "").trim();
  if (!series) return null;
  const issueIdentifier = normalizeFilenameIssue(match[2]!);
  // A bare trailing year is ambiguous without an explicit # token.
  if (/^\d{4}$/.test(issueIdentifier) && Number(issueIdentifier) >= 1900 && !/#\s*\d/.test(name))
    return null;
  return { series, issueIdentifier };
}

function normalizeFilenameIssue(value: string): string {
  return value.replace(
    /(^|\s)(-?\d+)(?=$|\.[A-Za-z])/,
    (_, prefix: string, digits: string) => `${prefix}${Number(digits)}`
  );
}

/** Presence/identity inspection only. Caller provides containment and pre/post stat fences. */
export async function inspectExistingComic(filePath: string): Promise<ComicEvidence | null> {
  const format = await inspectHeader(filePath);
  if (!format || path.extname(filePath).toLowerCase() !== `.${format}`) return null;
  let comicInfo: ComicInfo | null = null;
  if (format === "cbz") {
    const plan = await planZipArchive(filePath, budget);
    if (
      !plan.entries.some(
        (entry) => entry.kind === "file" && /\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(entry.path)
      )
    )
      return null;
    const infos = plan.entries.filter(
      (entry) => path.basename(entry.path).toLowerCase() === "comicinfo.xml"
    );
    if (infos.length > 1) throw new Error("Multiple ComicInfo records require review");
    const data = await readZipArchiveEntryBounded(
      filePath,
      plan,
      (entryPath) => path.basename(entryPath).toLowerCase() === "comicinfo.xml",
      2 * 1024 ** 2
    );
    if (data) comicInfo = parseComicInfo(data.toString("utf8"));
  }
  const embedded =
    comicInfo?.series?.trim() && comicInfo.number?.trim()
      ? { series: comicInfo.series.trim(), issueIdentifier: comicInfo.number.trim() }
      : null;
  const identity = embedded ?? filenameIdentity(filePath);
  if (!identity) return null;
  const startYear =
    embedded && comicInfo?.volume && comicInfo.volume >= 1900 && comicInfo.volume <= 2200
      ? comicInfo.volume
      : parentYear(filePath, identity.series);
  const volume = await readCvinfoVolume(path.dirname(filePath));
  return {
    path: filePath,
    format,
    ...identity,
    startYear,
    ...(volume ? { comicVineVolume: volume } : {}),
    comicInfo,
    source: embedded ? "comicinfo" : "filename",
    integrity: "not-verified",
  };
}

/** Caller owns the encompassing asset/identity transaction; existing manual values stay intact. */
export async function registerExistingComic(
  db: Db,
  evidence: ComicEvidence,
  fileAssetId: string
): Promise<string> {
  const linked = await db
    .selectFrom("comic_issues")
    .select("identity_id")
    .where("file_asset_id", "=", fileAssetId)
    .execute();
  if (linked.length > 1)
    throw new Error("Comic file already links multiple issues; review required");
  if (linked[0]) return linked[0].identity_id;
  let query = db
    .selectFrom("comic_series")
    .select("identity_id")
    .where("title", "=", evidence.series);
  query =
    evidence.startYear === null
      ? query.where("start_year", "is", null)
      : query.where("start_year", "=", evidence.startYear);
  const series = await query.execute();
  if (series.length > 1) throw new Error("Comic series identity is ambiguous; review required");
  const repo = new ComicRepository(db);
  // When the API import ran first the folder may omit the start year. A matching cvinfo
  // can disambiguate the volume, but cannot override contradictory title or year evidence.
  const volume = evidence.comicVineVolume;
  const [holder, duplicate] = volume ? await comicVineSeriesTargets(db, volume) : [];
  if (duplicate || (holder && series[0] && series[0].identity_id !== holder))
    throw new Error("Comic folder and library identify different series; review required");
  if (holder) {
    const held = await repo.getSeries(holder);
    if (!held || normalizedTitle(held.title) !== normalizedTitle(evidence.series) ||
        (held.start_year !== null && evidence.startYear !== null && evidence.startYear !== held.start_year))
      throw new Error("Comic folder disagrees with title or year; review required");
  }
  if (volume && series[0] && !holder) {
    const alias = await db.selectFrom("external_aliases").select("value")
      .where("identity_id", "=", series[0].identity_id).where("provider", "=", "comicvine")
      .where("namespace", "in", ["comic", "comic-series"]).executeTakeFirst();
    if (alias) throw new Error("Comic folder disagrees with the linked volume; review required");
  }
  const seriesId =
    holder ??
    series[0]?.identity_id ??
    (await repo.createSeries({
      title: evidence.series,
      startYear: evidence.startYear,
      publisher: evidence.comicInfo?.publisher ?? null,
      monitored: false,
      monitorNewIssues: false,
    }));
  const [existing, other] = await repo.matchingIssues(seriesId, evidence.issueIdentifier);
  if (other) throw new Error("Comic issue identity is ambiguous; review required");
  if (existing?.file_asset_id && existing.file_asset_id !== fileAssetId)
    throw new Error("Comic issue already has another file; review required");
  const issueId =
    existing?.identity_id ??
    (await repo.upsertIssue(seriesId, {
      issueIdentifier: evidence.issueIdentifier,
      title: evidence.comicInfo?.title ?? null,
      description: evidence.comicInfo?.summary ?? null,
      monitored: false,
    }, "insert"));
  await repo.linkIssueFile(issueId, fileAssetId);
  return issueId;
}
