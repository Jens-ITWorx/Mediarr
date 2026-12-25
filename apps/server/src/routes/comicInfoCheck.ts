import { lstat } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { parseComicInfo, type ComicInfo } from "@mediarr/comics";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";
import { readComicArchiveEntry } from "../services/local-artwork.js";
import type { Runtime } from "../services/runtime.js";

/**
 * OM068: does an issue's archive carry ComicInfo.xml metadata, and what does it say? Read only: the
 * archive is opened inside its registered comic library root and never written. Writing ComicInfo
 * into an existing library file is not offered here; new imports can be tagged by the opt-in
 * import setting.
 */
const params = z.object({ id: z.string().min(1).max(128) });
const MAX_COMICINFO_BYTES = 256 * 1024;

export type ComicInfoCheck =
  | {
      state: "present";
      fields: Partial<Record<ComicInfoField, string>>;
      missing: ComicInfoField[];
      /** OM068 compare (owner decision 2026-11-11): where the archive disagrees with Mediarr; never written */
      differs?: ComicInfoDifference[];
    }
  | { state: "absent" | "noFile" | "notZip" | "unreadable" };

export const COMICINFO_CHECK_FIELDS = ["series", "number", "title", "volume", "year", "writer", "penciller", "publisher", "summary"] as const;
export type ComicInfoField = (typeof COMICINFO_CHECK_FIELDS)[number];

/** The fields a reader such as Komga or Kavita sorts on, and which of them are missing. */
export function summarizeComicInfo(info: ComicInfo) {
  const fields: Partial<Record<ComicInfoField, string>> = {};
  const missing: ComicInfoField[] = [];
  for (const field of COMICINFO_CHECK_FIELDS) {
    const value = info[field];
    if (value === undefined || value === null || String(value).trim() === "") missing.push(field);
    else fields[field] = String(value).slice(0, field === "summary" ? 400 : 200);
  }
  return { fields, missing };
}

export interface ComicInfoDifference {
  field: "series" | "number" | "title";
  archive: string;
  mediarr: string;
}

const norm = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, " ");
const numberKey = (value: string): string => value.trim().replace(/^#/, "").replace(/^0+(?=\d)/, "");

/** OM068: compare the archive's own fields with what Mediarr stores; absent values are not differences. */
export function compareComicInfo(
  fields: Partial<Record<ComicInfoField, string>>,
  stored: { seriesTitle: string | null; issueIdentifier: string | null; issueTitle: string | null }
): ComicInfoDifference[] {
  const out: ComicInfoDifference[] = [];
  if (fields.series && stored.seriesTitle && norm(fields.series) !== norm(stored.seriesTitle))
    out.push({ field: "series", archive: fields.series, mediarr: stored.seriesTitle });
  if (fields.number && stored.issueIdentifier && numberKey(fields.number) !== numberKey(stored.issueIdentifier))
    out.push({ field: "number", archive: fields.number, mediarr: stored.issueIdentifier });
  if (fields.title && stored.issueTitle && norm(fields.title) !== norm(stored.issueTitle))
    out.push({ field: "title", archive: fields.title, mediarr: stored.issueTitle });
  return out;
}

export function isComicInfoEntry(path: string): boolean {
  return /^(?:[^/]+\/)?comicinfo\.xml$/i.test(path) && !path.startsWith("__MACOSX/");
}

export function registerComicInfoCheckRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/comics/issues/:id/comicinfo", { schema: { params, tags: ["comics"] } }, async (req): Promise<ComicInfoCheck> => {
    const { id } = params.parse(req.params);
    const issue = await db
      .selectFrom("comic_issues")
      .leftJoin("file_assets", "file_assets.id", "comic_issues.file_asset_id")
      .leftJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
      .select([
        "comic_issues.identity_id",
        "comic_issues.detected_archive_format",
        "comic_issues.issue_identifier",
        "comic_issues.title as issue_title",
        "comic_series.title as series_title",
        "file_assets.path",
        "file_assets.missing_since",
      ])
      .where("comic_issues.identity_id", "=", id)
      .executeTakeFirst();
    if (!issue) throw new AppError(ErrorCode.NOT_FOUND, "Issue not found", 404);
    if (!issue.path || issue.missing_since !== null) return { state: "noFile" };
    if (!["cbz", "cbr"].includes(issue.detected_archive_format ?? "") && !/\.cb[zr]$/i.test(issue.path))
      return { state: "notZip" };
    const roots: RegisteredRoot[] = runtime.workbench
      .roots()
      .filter((root) => root.kind === "library" && root.domain === "comic");
    try {
      await containPath(issue.path, roots);
      if (!(await lstat(issue.path)).isFile()) return { state: "unreadable" };
      const bytes = await readComicArchiveEntry(issue.path, isComicInfoEntry, MAX_COMICINFO_BYTES);
      if (!bytes) return { state: "absent" };
      const summary = summarizeComicInfo(parseComicInfo(bytes.toString("utf8")));
      const differs = compareComicInfo(summary.fields, {
        seriesTitle: issue.series_title ?? null,
        issueIdentifier: issue.issue_identifier,
        issueTitle: issue.issue_title,
      });
      return { state: "present", ...summary, ...(differs.length ? { differs } : {}) };
    } catch {
      return { state: "unreadable" };
    }
  });
}
