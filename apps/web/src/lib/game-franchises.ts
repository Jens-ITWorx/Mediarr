/** OM101 — owned games grouped by IGDB franchise. */
export interface FranchiseOverview {
  groups: Array<{
    name: string;
    games: Array<{ id: string; title: string; platform: string; year: number | null }>;
    platforms: string[];
  }>;
  unmatched: number;
  unrecorded: number;
  standalone: number;
}

type NoteKey = "gameFranchises.unmatched" | "gameFranchises.unrecorded" | "gameFranchises.standalone";

/** Honest notes for the games that are not in any group, only when there are any. */
export function franchiseNotes(overview: FranchiseOverview): Array<{ key: NoteKey; count: number }> {
  const notes: Array<{ key: NoteKey; count: number }> = [];
  if (overview.unmatched > 0) notes.push({ key: "gameFranchises.unmatched", count: overview.unmatched });
  if (overview.unrecorded > 0) notes.push({ key: "gameFranchises.unrecorded", count: overview.unrecorded });
  if (overview.standalone > 0) notes.push({ key: "gameFranchises.standalone", count: overview.standalone });
  return notes;
}
