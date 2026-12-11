import { lstat, opendir, stat } from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { caseFoldKey } from "@mediarr/naming";
import { containPath, planRenameCompanions, type RenameCompanion } from "@mediarr/storage";
import type { RenamePreviewRow } from "./renamePreview.js";

export interface RenamePreviewCompanion extends RenameCompanion {
  artifactIds: string[];
}

const DIRECTORY_LIMIT = 2000;
const COMPANION_LIMIT = 100;
const ARTIFACT_LIMIT = 2500;
type Listing = { names: string[]; truncated: boolean };

function requireReview(companion: RenamePreviewCompanion, warning: string): void {
  companion.status = "needs_review";
  companion.proposedPath = null;
  companion.warnings.push(warning);
}

const pathKey = (value: string): string => caseFoldKey(path.resolve(value).replace(/\\/g, "/"));

async function companionClaims(db: Db, paths: Set<string>) {
  const query = db
    .selectFrom("subtitle_artifacts")
    .select(["id", "media_file_asset_id", "path"])
    .where("kind", "=", "external")
    .where("path", "is not", null)
    .orderBy("id")
    .limit(ARTIFACT_LIMIT);
  const claims: Array<{ id: string; media_file_asset_id: string | null; path: string | null }> = [];
  if (!paths.size) return claims;
  let after: string | null = null;
  // Lexical, Unicode and case aliases must use the same portable path key as
  // collision checking. SQL equality would miss foreign claims. Walk bounded
  // keyset pages, retaining only relevant claims; unrelated library subtitles
  // must not exhaust the preview's ownership-evidence budget.
  while (true) {
    const page = await (after === null ? query : query.where("id", ">", after)).execute();
    for (const claim of page) {
      if (claim.path && paths.has(pathKey(claim.path))) {
        claims.push(claim);
        if (claims.length > ARTIFACT_LIMIT) return claims;
      }
    }
    if (page.length < ARTIFACT_LIMIT) return claims;
    after = page.at(-1)!.id;
  }
}

// This is a bounded observation, never a receipt or authorization for a filesystem effect.
export async function finishRenameCompanions(
  db: Db,
  rows: RenamePreviewRow[],
  /** A plain root, or (G8 root move) the source root and the distinct target root folder. */
  rootPaths: Map<string, string | { source: string; target: string }>
): Promise<void> {
  if (!rows.length) return;
  const artifacts = await db
    .selectFrom("subtitle_artifacts")
    .selectAll()
    .where(
      "media_file_asset_id",
      "in",
      rows.map((row) => row.fileAssetId)
    )
    .where("kind", "=", "external")
    .orderBy("id")
    .limit(ARTIFACT_LIMIT + 1)
    .execute();
  const artifactsTruncated = artifacts.length > ARTIFACT_LIMIT;
  let remainingCompanions = ARTIFACT_LIMIT;
  const listings = new Map<string, Promise<Listing>>();
  function list(directory: string): Promise<Listing> {
    let pending = listings.get(directory);
    if (!pending) {
      pending = (async () => {
        const names: string[] = [];
        try {
          const entries = await opendir(directory);
          for await (const entry of entries) {
            if (names.length === DIRECTORY_LIMIT) return { names, truncated: true };
            names.push(entry.name);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        return { names, truncated: false };
      })();
      listings.set(directory, pending);
    }
    return pending;
  }

  for (const row of rows) {
    const rowLimit = Math.min(COMPANION_LIMIT, remainingCompanions);
    const parentNeedsReview = row.status === "needs_review";
    const rootEntry = rootPaths.get(row.fileAssetId)!;
    const rootPath = typeof rootEntry === "string" ? rootEntry : rootEntry.source;
    const roots = [{ id: "preview", kind: "library" as const, path: rootPath, writable: false }];
    const targetRoots =
      typeof rootEntry === "string"
        ? roots
        : [{ id: "preview", kind: "library" as const, path: rootEntry.target, writable: false }];
    const bound = artifacts.filter((artifact) => artifact.media_file_asset_id === row.fileAssetId);
    const companions = new Map<string, RenamePreviewCompanion>();
    const sourceDirectory = path.dirname(row.currentPath);
    try {
      if (!(await stat(rootPath)).isDirectory()) throw new Error("Unavailable library root");
      await containPath(sourceDirectory, roots);
      const source = await list(sourceDirectory);
      // Include missing bound paths, so cached inventory never hides a missing companion.
      const names = [
        ...new Set([
          ...source.names,
          ...bound.flatMap((artifact) =>
            artifact.path && path.dirname(artifact.path) === sourceDirectory
              ? [path.basename(artifact.path)]
              : []
          ),
        ]),
      ];
      let targetNames: string[] | undefined;
      if (row.proposedPath) {
        await containPath(path.dirname(row.proposedPath), targetRoots);
        const target = await list(path.dirname(row.proposedPath));
        if (!target.truncated) targetNames = target.names;
      }
      const planned = planRenameCompanions({
        sourcePath: row.currentPath,
        targetPath: row.proposedPath ?? row.currentPath,
        names,
        ...(targetNames ? { targetNames } : {}),
      });
      row.companionsTruncated = source.truncated || artifactsTruncated || planned.length > rowLimit;
      for (const companion of planned.slice(0, rowLimit))
        companions.set(companion.currentPath, { ...companion, artifactIds: [] });
    } catch {
      row.warnings.push(
        "Companion directory containment or availability could not be verified safely."
      );
      row.companionsTruncated = artifactsTruncated;
    }

    for (const artifact of bound.slice(0, ARTIFACT_LIMIT)) {
      if (!artifact.path) {
        row.warnings.push(`External subtitle artifact ${artifact.id} has no recorded path.`);
        continue;
      }
      let companion = companions.get(artifact.path);
      if (!companion) {
        if (companions.size >= rowLimit) {
          row.companionsTruncated = true;
          continue;
        }
        companion = {
          currentPath: artifact.path,
          proposedPath: null,
          kind: "subtitle",
          status: "needs_review",
          language: artifact.language,
          forced: Boolean(artifact.forced),
          hearingImpaired: Boolean(artifact.hearing_impaired),
          artifactIds: [],
          warnings: ["The recorded subtitle path has no unambiguous media-basename association."],
        };
        companions.set(artifact.path, companion);
      }
      companion.artifactIds.push(artifact.id);
      if (artifact.superseded_at)
        requireReview(
          companion,
          "This subtitle artifact is superseded and must not be renamed automatically."
        );
      if (
        companion.kind !== "subtitle" ||
        (companion.language !== null &&
          companion.language.toLowerCase() !== artifact.language.toLowerCase()) ||
        companion.forced !== Boolean(artifact.forced) ||
        companion.hearingImpaired !== Boolean(artifact.hearing_impaired)
      )
        requireReview(
          companion,
          "Recorded subtitle metadata conflicts with the filename evidence."
        );
      if (companion.artifactIds.length > 1)
        requireReview(companion, "Multiple subtitle artifacts claim the same companion path.");
      companion.language ??= artifact.language;
    }

    row.companions = [...companions.values()].sort((a, b) =>
      a.currentPath < b.currentPath ? -1 : a.currentPath > b.currentPath ? 1 : 0
    );
    remainingCompanions -= row.companions.length;
    for (const companion of row.companions) {
      companion.artifactIds.sort();
      if (companion.status === "preserved") continue;
      if (parentNeedsReview || row.warnings.length || row.companionsTruncated) {
        requireReview(
          companion,
          "The media evidence or complete companion set requires review first."
        );
      }
      try {
        await containPath(companion.currentPath, roots);
        if (!(await lstat(companion.currentPath)).isFile()) throw new Error("Not a regular file");
        if (companion.proposedPath) {
          await containPath(companion.proposedPath, targetRoots);
          if (companion.proposedPath !== companion.currentPath) {
            const target = await list(path.dirname(companion.proposedPath));
            if (target.truncated)
              requireReview(
                companion,
                "The complete target directory could not be checked for collisions."
              );
            else if (
              target.names.some(
                (name) => caseFoldKey(name) === caseFoldKey(path.basename(companion.proposedPath!))
              )
            )
              requireReview(
                companion,
                "The companion target is occupied by a case-fold-equivalent directory entry."
              );
          }
        }
      } catch {
        requireReview(
          companion,
          "The companion source or target is missing, nonregular or not safely contained in the library root."
        );
      }
    }
    if (row.companionsTruncated)
      row.warnings.push(
        "The companion set exceeds the bounded preview; the complete set requires review."
      );
    if (row.companions.some((companion) => companion.status === "needs_review"))
      row.warnings.push("One or more companions require review before the media rename.");
    if (row.warnings.length) row.status = "needs_review";
  }

  const claimPaths = new Set(rows.flatMap((row) => row.companions.flatMap((companion) =>
    [companion.currentPath, companion.proposedPath].filter((value): value is string => value !== null).map(pathKey)
  )));
  const claims = await companionClaims(db, claimPaths);
  const claimsByPath = new Map<string, typeof claims>();
  for (const claim of claims) {
    if (!claim.path) continue;
    const key = pathKey(claim.path);
    claimsByPath.set(key, [...(claimsByPath.get(key) ?? []), claim]);
  }
  const destinations = new Map<
    string,
    Array<{ row: RenamePreviewRow; companion?: RenamePreviewCompanion }>
  >();
  for (const row of rows) {
    if (row.proposedPath) {
      const key = pathKey(row.proposedPath);
      destinations.set(key, [...(destinations.get(key) ?? []), { row }]);
    }
    for (const companion of row.companions) {
      if (companion.proposedPath && companion.status !== "preserved") {
        const key = pathKey(companion.proposedPath);
        destinations.set(key, [...(destinations.get(key) ?? []), { row, companion }]);
      }
      const foreign = (claimsByPath.get(pathKey(companion.currentPath)) ?? []).filter(
        (claim) => claim.media_file_asset_id !== row.fileAssetId
      );
      const targetClaims =
        companion.proposedPath && pathKey(companion.proposedPath) !== pathKey(companion.currentPath)
          ? (claimsByPath.get(pathKey(companion.proposedPath)) ?? [])
          : [];
      if (foreign.length || targetClaims.length) {
        companion.artifactIds = [
          ...new Set([
            ...companion.artifactIds,
            ...foreign.map((claim) => claim.id),
            ...targetClaims.map((claim) => claim.id),
          ]),
        ].sort();
        requireReview(
          companion,
          "The source is shared with another media asset or the proposed target has an existing subtitle artifact claim."
        );
      }
      if (claims.length > ARTIFACT_LIMIT && companion.status !== "preserved") {
        requireReview(
          companion,
          "Complete subtitle ownership evidence exceeds the bounded lookup."
        );
        row.companionsTruncated = true;
      }
    }
  }
  for (const group of destinations.values()) {
    if (group.length < 2) continue;
    for (const { row, companion } of group) {
      if (companion)
        requireReview(
          companion,
          "Multiple media or companion proposals resolve to the same target path."
        );
      else row.warnings.push("A media and companion proposal resolve to the same target path.");
      row.status = "needs_review";
    }
  }
  for (const row of rows) {
    const pairs = new Map<string, RenamePreviewCompanion[]>();
    for (const companion of row.companions) {
      if (
        companion.kind !== "subtitle" ||
        ![".idx", ".sub"].includes(path.extname(companion.currentPath).toLowerCase())
      )
        continue;
      const key = pathKey(companion.currentPath.slice(0, -4));
      pairs.set(key, [...(pairs.get(key) ?? []), companion]);
    }
    for (const group of pairs.values()) {
      if (!group.some((companion) => companion.status === "needs_review")) continue;
      for (const companion of group)
        requireReview(
          companion,
          "Both IDX/SUB members require review after binding, filesystem or collision checks."
        );
    }
    if (row.companions.some((companion) => companion.status === "needs_review")) {
      row.status = "needs_review";
      const warning = "One or more companions require review before the media rename.";
      if (!row.warnings.includes(warning)) row.warnings.push(warning);
    }
  }
}
