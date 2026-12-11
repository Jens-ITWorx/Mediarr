/**
 * OM008 — the "New and upcoming" tab of Music: releases of followed artists from the last 30 and
 * the next 60 days, split into what came out and what is coming, with Mediarr's status per release.
 */
export type MusicUpcomingStatus = "present" | "wanted" | "ignored";

export interface MusicUpcomingRelease {
  albumId: string;
  artistId: string;
  artistName: string;
  title: string;
  albumType: string;
  releaseDate: string;
  upcoming: boolean;
  status: MusicUpcomingStatus;
}

export type MusicUpcomingFilter = "all" | MusicUpcomingStatus;

export function splitMusicUpcoming(
  releases: readonly MusicUpcomingRelease[],
  filter: MusicUpcomingFilter = "all"
): { recent: MusicUpcomingRelease[]; upcoming: MusicUpcomingRelease[] } {
  const shown = releases.filter((release) => filter === "all" || release.status === filter);
  return {
    // newest first for what came out, soonest first for what is coming
    recent: shown
      .filter((release) => !release.upcoming)
      .sort((a, b) => b.releaseDate.localeCompare(a.releaseDate) || a.title.localeCompare(b.title)),
    upcoming: shown
      .filter((release) => release.upcoming)
      .sort((a, b) => a.releaseDate.localeCompare(b.releaseDate) || a.title.localeCompare(b.title)),
  };
}

export function countByStatus(releases: readonly MusicUpcomingRelease[]): Record<MusicUpcomingStatus, number> {
  const counts: Record<MusicUpcomingStatus, number> = { present: 0, wanted: 0, ignored: 0 };
  for (const release of releases) counts[release.status] += 1;
  return counts;
}
