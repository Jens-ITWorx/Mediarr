import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db, SoulseekCandidateSnapshotsTable } from "@mediarr/database";
import { MusicRepository } from "@mediarr/domain";

const ALBUM_REF = /^album:([0-9A-Za-z][0-9A-Za-z_-]{0,127})$/;

/**
 * Source-tagged public view of one immutable Soulseek candidate snapshot. Soulseek is a peer/file
 * source, so it carries peer, queue, speed and completeness instead of torrent-release fields.
 */
export function publicSoulseekSnapshot(row: SoulseekCandidateSnapshotsTable) {
  const candidate = JSON.parse(row.candidate) as {
    username: string;
    folder: string;
    uploadSpeed: number | null;
    queueLength: number | null;
    hasFreeUploadSlot: boolean;
    audioFileCount: number;
    totalSizeBytes: number;
  };
  const completeness = row.completeness
    ? (JSON.parse(row.completeness) as {
        matchedTracks: number;
        expectedTracks: number;
        complete: boolean;
        missingTracks: string[];
      })
    : null;
  return {
    id: row.id,
    source: "soulseek" as const,
    resourceRef: row.resource_ref,
    peer: candidate.username,
    folder: candidate.folder,
    uploadSpeed: candidate.uploadSpeed,
    queueLength: candidate.queueLength,
    hasFreeUploadSlot: candidate.hasFreeUploadSlot,
    audioFileCount: candidate.audioFileCount,
    totalSizeBytes: candidate.totalSizeBytes,
    completeness,
    peerScore: row.peer_score,
    decision: row.decision,
    reason: row.reason,
    matchEvidence: JSON.parse(row.match_evidence) as unknown,
    capturedAt: row.captured_at,
  };
}

export type PublicSoulseekSnapshot = ReturnType<typeof publicSoulseekSnapshot>;

const DECISION_ORDER: Record<string, number> = { selected: 0, pending: 1, rejected: 2 };

/** One run persists at most five folders per strategy; this bounds the rows read for a run. */
const RUN_SCAN_LIMIT = 100;

function runIdOf(row: { match_evidence: string; search_id: string }): string {
  try {
    const evidence = JSON.parse(row.match_evidence) as { runId?: unknown };
    if (typeof evidence.runId === "string") return `run:${evidence.runId}`;
  } catch {
    // Unreadable evidence still belongs to its own search.
  }
  return `search:${row.search_id}`;
}

/**
 * Release Explorer's Soulseek source for one album: the latest persisted Soulseek run (the best
 * evaluated peer folders of each search strategy it tried, selected first) plus whether an slskd
 * integration is enabled. Read-only: it never contacts slskd; a fresh search runs through the
 * guarded `music.acquire` job, which persists new snapshots that this view then shows.
 */
export async function readSoulseekExplorer(db: Db, resourceRef: string) {
  const match = ALBUM_REF.exec(resourceRef);
  if (!match)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.soulseek_search_targets_an_album_e1c4d8d03b"),
      400
    );
  const album = await new MusicRepository(db).getAlbum(match[1]!);
  if (!album) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.album_not_found_67bcbdd015"), 404);

  const integration = await db
    .selectFrom("integrations")
    .select("id")
    .where("kind", "=", "slskd")
    .where("enabled", "=", 1)
    .executeTakeFirst();
  const recent = await db
    .selectFrom("soulseek_candidate_snapshots")
    .selectAll()
    .where("resource_ref", "=", resourceRef)
    .orderBy("captured_at", "desc")
    .orderBy("id", "desc")
    .limit(RUN_SCAN_LIMIT)
    .execute();
  const latestRun = recent[0] ? runIdOf(recent[0]) : null;
  const rows = latestRun ? recent.filter((row) => runIdOf(row) === latestRun) : [];
  const candidates = rows
    .map((row) => {
      // Internal evidence ids stay in the Decision Inspector; this view needs no matchEvidence.
      const { matchEvidence: _evidence, ...view } = publicSoulseekSnapshot(row);
      return view;
    })
    .sort(
      (a, b) =>
        (DECISION_ORDER[a.decision] ?? 3) - (DECISION_ORDER[b.decision] ?? 3) ||
        b.peerScore - a.peerScore ||
        a.peer.localeCompare(b.peer) ||
        a.folder.localeCompare(b.folder)
    );
  return {
    resourceRef,
    album: {
      identityId: album.identityId,
      title: album.title,
      releaseYear: album.releaseYear,
      trackCount: album.editions.find((edition) => edition.isDefault)?.tracks.length ?? null,
    },
    configured: integration !== undefined,
    latest: rows[0]
      ? {
          capturedAt: rows[0].captured_at,
          strategies: new Set(rows.map((row) => row.search_id)).size,
          candidates,
        }
      : null,
  };
}
