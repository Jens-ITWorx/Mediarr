import { API_V1 } from "@mediarr/contracts/core";
import type { MessageKey } from "../i18n/messages.js";

/**
 * SN071: the onboarding test drive with one existing movie. It only READS: the existing
 * interactive search stream (indexers are queried and the decision is shown) and the in-memory
 * naming preview. These are all the endpoints it may call; nothing here can acquire or grab.
 */
export const TEST_DRIVE_ENDPOINTS = {
  movies: "/movies",
  onboarding: "/system/onboarding",
  movieRoots: "/root-folders?domain=movie",
  namingTemplates: "/naming/templates",
  namingPreview: "/naming/preview",
  searchStream: "/search/interactive/stream",
} as const;

export function testDriveStreamUrl(movieId: string): string {
  const params = new URLSearchParams({ resourceRef: `movie:${movieId}`, fresh: "true" });
  return `${API_V1}${TEST_DRIVE_ENDPOINTS.searchStream}?${params.toString()}`;
}

/** The subset of an evaluated candidate the test drive reads. */
export interface TestDriveCandidate {
  groupKey: string;
  title: string;
  indexers: string[];
  seeders: number | null;
  quality: string;
  formatScore: number;
  matchedFormats: { name: string; score: number }[];
  rejections: string[];
  pending: boolean;
  accepted: boolean;
  parsed?: { releaseGroup?: string | null; editions?: string[] } | null;
}

export interface TestDriveOutcome {
  total: number;
  accepted: number;
  rejected: number;
  winner: TestDriveCandidate | null;
  /** why the winner was chosen, as message keys with values */
  reasons: { key: MessageKey; vars?: Record<string, string | number> }[];
  /** the most common rejection reasons when nothing was chosen */
  topRejections: { reason: string; count: number }[];
}

export function testDriveOutcome(
  candidates: readonly TestDriveCandidate[],
  winnerGroupKey: string | null
): TestDriveOutcome {
  const accepted = candidates.filter((candidate) => candidate.accepted).length;
  const winner = winnerGroupKey
    ? (candidates.find((candidate) => candidate.groupKey === winnerGroupKey) ?? null)
    : null;
  const reasons: TestDriveOutcome["reasons"] = [];
  if (winner) {
    reasons.push({ key: "testDrive.reason.quality", vars: { quality: winner.quality } });
    reasons.push({ key: "testDrive.reason.score", vars: { score: winner.formatScore } });
    if (winner.matchedFormats.length > 0)
      reasons.push({
        key: "testDrive.reason.formats",
        vars: { formats: winner.matchedFormats.map((format) => format.name).join(", ") },
      });
    if (accepted > 1) reasons.push({ key: "testDrive.reason.ranked", vars: { count: accepted } });
    if (winner.pending) reasons.push({ key: "testDrive.reason.pending" });
  }
  const tally = new Map<string, number>();
  if (!winner)
    for (const candidate of candidates)
      for (const reason of candidate.rejections) tally.set(reason, (tally.get(reason) ?? 0) + 1);
  const topRejections = [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([reason, count]) => ({ reason, count }));
  return { total: candidates.length, accepted, rejected: candidates.length - accepted, winner, reasons, topRejections };
}

/** The movie naming template in effect: a stored override, else the default. */
export function movieFileTemplate(templates: unknown): string | null {
  if (!templates || typeof templates !== "object") return null;
  const { overrides, defaults } = templates as { overrides?: Record<string, unknown>; defaults?: Record<string, unknown> };
  const value = overrides?.movieFile ?? defaults?.movieFile;
  return typeof value === "string" && value.trim() ? value : null;
}

/** The body for the naming preview: the chosen movie with the chosen release's quality and group. */
export function namingPreviewBody(
  template: string,
  movie: { title: string; year: number | null },
  winner: TestDriveCandidate | null
) {
  const releaseGroup = winner?.parsed?.releaseGroup?.trim();
  return {
    domain: "movie" as const,
    template,
    movie: {
      title: movie.title,
      year: movie.year,
      ...(winner?.quality ? { quality: winner.quality.slice(0, 64) } : {}),
      ...(releaseGroup ? { releaseGroup: releaseGroup.slice(0, 64) } : {}),
    },
  };
}

/** A path under the one movie root folder, or the relative path when the root is not unambiguous. */
export function targetPath(samplePath: string, movieRoots: readonly string[]): { path: string; rooted: boolean } {
  if (movieRoots.length !== 1) return { path: samplePath, rooted: false };
  const root = movieRoots[0]!.replace(/[\\/]+$/, "");
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const relative = samplePath.replace(/^[\\/]+/, "");
  return { path: `${root}${separator}${separator === "\\" ? relative.replace(/\//g, "\\") : relative}`, rooted: true };
}
