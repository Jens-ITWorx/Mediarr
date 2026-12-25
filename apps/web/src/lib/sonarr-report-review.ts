import type { SonarrProviderDisposition, SonarrProviderReviewed } from "./sonarr-provider-review.js";

export type SonarrReportOperation = SonarrProviderDisposition | "metadata";

export interface ReportMetadataReview {
  path: string;
  title: string;
  before: { sizeBytes: number; inode: string | null };
  after: { sizeBytes: number; inode: string | null };
}
export interface SonarrReportPreview {
  reportId: string;
  held: { path: string; reason: string; detail?: string }[];
  providerReviewed?: SonarrProviderReviewed[];
  metadataRefreshes?: ReportMetadataReview[];
}
export interface SonarrReportApply {
  reportId: string;
  backup: string;
  linksCreated: number;
  episodesCreated: number;
  assetsRefreshed?: number;
  retainedConfirmed?: number;
  aliasesVerified?: number;
  linksRebound?: number;
  decisionsRecorded?: number;
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A correction moves a file off at least one episode and onto episodes it does not keep. */
export function validCorrection(episodeIds: unknown[], previousEpisodeId: unknown, previousEpisodeIds?: unknown) {
  const previous = Array.isArray(previousEpisodeIds) ? previousEpisodeIds : [previousEpisodeId];
  return nonempty(previousEpisodeId) && previous[0] === previousEpisodeId && previous.length > 0 &&
    previous.every((id) => typeof id === "string" && id !== "" && !episodeIds.includes(id)) &&
    new Set(previous).size === previous.length;
}

export function validSonarrReportSource(source?: unknown): string | null {
  if (!object(source) || source.app !== "sonarr" || !nonempty(source.location) ||
      source.location.length > 512 || source.location !== source.location.trim()) return null;
  try {
    const url = new URL(source.location);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      !url.search && !url.hash ? source.location : null;
  } catch {
    return null;
  }
}

export function reviewOperationAllows(operation: SonarrReportOperation, reason: string): boolean {
  switch (operation) {
    case "metadata":
      return reason === "sonarr-retained-file-evidence-changed";
    case "link":
      return reason === "episode-identity-unverified" || reason === "sonarr-link-requires-review";
    case "retain":
      return reason === "episode-identity-unverified" || reason === "sonarr-existing-link-unverified" ||
        reason === "local-file-owner-conflict";
    case "rebind":
    case "release":
      return reason === "local-file-owner-conflict";
    case "accept":
      return reason === "donor-episode-unassigned" || reason === "episode-identity-unverified" ||
        reason === "sonarr-link-requires-review" || reason === "sonarr-existing-link-unverified" ||
        reason === "local-file-owner-conflict";
    case "detach":
      return reason === "donor-episode-unassigned" || reason === "episode-identity-unverified" ||
        reason === "sonarr-existing-link-unverified" || reason === "local-file-owner-conflict";
  }
}

export function heldSonarrReportPreview(value: unknown): SonarrReportPreview["held"] {
  if (!object(value) || !Array.isArray(value.held)) return [];
  return value.held.flatMap((row: unknown) =>
    object(row) && nonempty(row.path) && nonempty(row.reason) ? [{
      path: row.path, reason: row.reason,
      ...(nonempty(row.detail) ? { detail: row.detail.slice(0, 500) } : {}),
    }] : []);
}

function fileWitness(value: unknown): boolean {
  return object(value) && typeof value.sizeBytes === "number" && Number.isSafeInteger(value.sizeBytes) &&
    value.sizeBytes >= 0 && (value.inode === null || nonempty(value.inode));
}

export function verifiedSonarrReportPreview(
  value: unknown, selection: readonly { path: string; operation: SonarrReportOperation }[]
): value is SonarrReportPreview {
  if (!object(value) || !nonempty(value.reportId) || !uuid.test(value.reportId) ||
      !Array.isArray(value.held) || value.held.length !== 0 || !selection.length) return false;
  const metadata = selection[0]!.operation === "metadata";
  if (selection.some(({ operation }) => (operation === "metadata") !== metadata) ||
      (metadata ? value.providerReviewed : value.metadataRefreshes) !== undefined) return false;
  const rows = metadata ? value.metadataRefreshes : value.providerReviewed;
  if (!Array.isArray(rows) || selection.length !== rows.length) return false;
  const expected = new Map(selection.map(({ path, operation }) => [path, operation]));
  return rows.every((row: unknown) => {
    if (!object(row) || !nonempty(row.path)) return false;
    const operation = expected.get(row.path);
    if (!operation || !expected.delete(row.path)) return false;
    if (operation === "metadata") return nonempty(row.title) && fileWitness(row.before) && fileWitness(row.after);
    // A released, detached or accepted file may have no episode at all.
    if (row.disposition !== operation || !Array.isArray(row.episodeIds) || !row.episodeIds.every(nonempty) ||
        (!row.episodeIds.length && !["release", "accept", "detach"].includes(operation))) return false;
    if (operation === "detach" && row.episodeIds.length) return false;
    return !["rebind", "release", "detach"].includes(operation) || validCorrection(row.episodeIds, row.previousEpisodeId, row.previousEpisodeIds);
  });
}

export interface SonarrHoldRow { donorPath: string; reason: string; title?: string | null }

/**
 * Bulk selection for a provider review: every held file with one reason (optionally one series,
 * matched on its exact title) that the chosen operation may resolve, up to the remaining room.
 */
export async function collectSonarrBulkSelection(
  read: (after: number) => Promise<{ findings: SonarrHoldRow[]; nextAfter: number | null }>,
  { reason, operation, series, room, selected }: {
    reason: string;
    operation: SonarrReportOperation;
    series: string;
    room: number;
    selected: ReadonlySet<string>;
  },
): Promise<{ paths: string[]; more: boolean }> {
  const title = series.trim().toLocaleLowerCase();
  const paths: string[] = [];
  if (room <= 0 || !reviewOperationAllows(operation, reason)) return { paths, more: false };
  for (let after: number | null = 0; after !== null;) {
    const page = await read(after);
    for (const row of page.findings) {
      if (row.reason !== reason || !row.donorPath || row.donorPath.length > 4096 ||
          selected.has(row.donorPath) || paths.includes(row.donorPath)) continue;
      if (title && (row.title ?? "").trim().toLocaleLowerCase() !== title) continue;
      if (paths.length === room) return { paths, more: true };
      paths.push(row.donorPath);
    }
    after = page.nextAfter;
  }
  return { paths, more: false };
}
