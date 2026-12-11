import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { DEFAULT_TEMPLATES } from "@mediarr/naming";
import { NamingEngine } from "@mediarr/naming";
import type { ChangeImpact } from "./operations.js";
import {
  RenamePreviewService,
  type NamingTemplateDraft,
  type RenamePreviewResult,
} from "./renamePreview.js";
import type { Runtime } from "./runtime.js";

/** Movie and Series templates a Change Planner draft may change, with their token domain. */
const TEMPLATE_DOMAINS = {
  movieFolder: "movie",
  movieFile: "movie",
  movieFileMerged: "movie",
  seriesFolder: "episode",
  seasonFolder: "episode",
  episodeFile: "episode",
  animeEpisodeFile: "episode",
  dailyEpisodeFile: "episode",
} as const satisfies Partial<Record<keyof typeof DEFAULT_TEMPLATES, "movie" | "episode">>;
type DraftKey = keyof typeof TEMPLATE_DOMAINS;

/** Items previewed per projection; larger libraries report an estimate. */
const ITEM_LIMIT = 400;
const SAMPLE = 20;

/**
 * Change Planner impact of editing Movie/Series naming templates before saving them (#229): the
 * same rename projection the per-item rename review uses, run under the current templates and
 * under the draft, over a bounded set of library items. It reports how many files would be
 * renamed, newly or no longer, and how many would need review (collisions, ambiguous mappings).
 * Read-only: nothing is renamed or saved.
 */
export async function planNamingChange(
  db: Db,
  runtime: Runtime,
  rawDraft: Record<string, string>
): Promise<ChangeImpact> {
  const draft: NamingTemplateDraft = {};
  for (const [key, value] of Object.entries(rawDraft)) {
    if (!Object.hasOwn(TEMPLATE_DOMAINS, key))
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.unknown_movie_series_template_f31855bdfa", { apiValue0: `${key}` }), 400);
    const check = NamingEngine.validate(value, TEMPLATE_DOMAINS[key as DraftKey]);
    if (!check.valid)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.template_has_unknown_tokens_23ae706c05", { apiValue0: `${key}`, apiValue1: `${check.unknownTokens.join(", ") || "invalid syntax"}` }),
        400
      );
    draft[key as DraftKey] = value;
  }
  if (!Object.keys(draft).length)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.change_at_least_one_template_656cdad0e1"), 400);
  const touchesMovies = Object.keys(draft).some((key) => key.startsWith("movie"));
  const touchesSeries = Object.keys(draft).some((key) => !key.startsWith("movie"));
  // Split the budget so a large Movie library can never crowd Series out of the projection.
  const perKind = touchesMovies && touchesSeries ? ITEM_LIMIT / 2 : ITEM_LIMIT;
  const [movieIds, seriesIds] = await Promise.all([
    touchesMovies
      ? db
          .selectFrom("movies")
          .select("identity_id")
          .orderBy("identity_id")
          .limit(perKind + 1)
          .execute()
      : [],
    touchesSeries
      ? db
          .selectFrom("series")
          .select("identity_id")
          .orderBy("identity_id")
          .limit(perKind + 1)
          .execute()
      : [],
  ]);
  const truncated = movieIds.length > perKind || seriesIds.length > perKind;
  const scanned = [
    ...movieIds.slice(0, perKind).map((row) => `movie:${row.identity_id}`),
    ...seriesIds.slice(0, perKind).map((row) => `series:${row.identity_id}`),
  ];
  const previews = new RenamePreviewService(db, runtime);
  let filesScanned = 0,
    renameBefore = 0,
    renameAfter = 0,
    reviewAfter = 0,
    targetChanged = 0;
  const sample: { resourceRef: string; currentPath: string; proposedPath: string | null }[] = [];
  let partial = false;
  for (const resourceRef of scanned) {
    const [current, next] = (await Promise.all([
      previews.preview(resourceRef),
      previews.preview(resourceRef, false, draft),
    ])) as [RenamePreviewResult | null, RenamePreviewResult | null];
    if (!current || !next) continue;
    if (current.truncated || next.truncated) partial = true;
    const before = new Map(current.rows.map((row) => [row.fileAssetId, row]));
    for (const row of next.rows) {
      filesScanned++;
      const prior = before.get(row.fileAssetId);
      if (prior?.status === "ready") renameBefore++;
      if (row.status === "ready") renameAfter++;
      if (row.status === "needs_review") reviewAfter++;
      if (prior && prior.proposedPath !== row.proposedPath) {
        targetChanged++;
        if (sample.length < SAMPLE)
          sample.push({
            resourceRef,
            currentPath: row.currentPath,
            proposedPath: row.proposedPath,
          });
      }
    }
  }
  const complete = !truncated && !partial;
  const confidence = complete ? "known" : "estimated";
  return {
    area: "naming",
    before: Object.fromEntries(Object.keys(draft).map((key) => [key, "current template"])),
    after: draft,
    affectedEntities: { value: targetChanged, confidence },
    existingFiles: { value: filesScanned, confidence },
    // Renames stay on the same filesystem (hardlink-preserving moves); nothing is copied.
    estimatedOps: {
      hardlinkPreservingMoves: renameAfter,
      crossDeviceCopies: 0,
      collisions: reviewAfter,
      confidence: "estimated",
    },
    estimatedDataMovementBytes: { value: 0, confidence: "estimated" },
    rollback: {
      possible: true,
      note: "Saving a template changes no files. Renames run only through the per-item rename review; restoring the previous template and renaming again reverses them.",
    },
    naming: {
      itemsScanned: scanned.length,
      complete,
      filesScanned,
      renamesBefore: renameBefore,
      renamesAfter: renameAfter,
      targetsChanged: targetChanged,
      needsReviewAfter: reviewAfter,
      sample,
    },
  };
}
