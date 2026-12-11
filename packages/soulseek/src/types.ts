/**
 * Soulseek is NOT a traditional indexer. Results are PEER/FILE/FOLDER based and MUTABLE — a peer's
 * folder can change or vanish between search, decision and transfer. These types model that reality
 * (peer state + observed file listing + completeness), and every evaluation/grab persists an
 * IMMUTABLE snapshot so a historical decision never silently changes when the peer later mutates.
 */

export interface PeerFile {
  filename: string; // as reported by the peer (remote path)
  sizeBytes: number;
  extension: string | null; // lower-cased, no dot
  bitRate?: number | null; // when the peer advertises it (evidence only — not trusted metadata)
  lengthSeconds?: number | null;
}

/**
 * A peer-to-peer search source (master TODO 200): Soulseek through slskd today. A search returns
 * folder-grouped candidates with the observed peer state; downloading stays with the source's own
 * isolated batch executor. Acquisition logic depends on this contract, not on a concrete client.
 */
export interface PeerSearchSource {
  readonly key: string;
  search(
    text: string,
    opts?: { waitMs?: number; beforeRequest?: () => Promise<void> }
  ): Promise<PeerCandidate[]>;
}

/** One candidate = one peer's folder of files that answered a search. */
export interface PeerCandidate {
  /** stable id for this candidate within a search (peer + folder hash) */
  id: string;
  username: string;
  /** peer availability at observation time */
  online: boolean;
  /** upload slots free (immediately downloadable) */
  hasFreeUploadSlot: boolean;
  /** peer's advertised upload speed (bytes/s) */
  uploadSpeed: number | null;
  /** number of queued transfers ahead of us */
  queueLength: number | null;
  /** the folder these files share (remote path) */
  folder: string;
  files: PeerFile[];
  totalSizeBytes: number;
  /** audio files only (the acquirable payload) */
  audioFileCount: number;
  observedAt: string; // ISO — when this candidate state was seen
}

/** How a candidate covers what we want (album tracks / a single missing track). */
export interface CompletenessEvidence {
  /** Evidence that cannot be evaluated safely must never become an automatic selection. */
  reviewReason?: string;
  expectedTracks: number;
  matchedTracks: number;
  extraAudioFiles: number;
  missingTracks: string[]; // wanted track ids/titles not represented
  complete: boolean;
}

/**
 * The IMMUTABLE record captured when Mediarr evaluates/grabs a candidate. Historical Decision
 * Inspector records read from THIS — never re-querying the (mutable) peer.
 */
export interface CandidateSnapshot {
  id: string;
  searchId: string;
  resourceRef: string;
  candidate: PeerCandidate;
  completeness: CompletenessEvidence | null;
  /** matching evidence (artist/album/track identity confidence) */
  matchEvidence: Record<string, unknown>;
  /** peer reliability + convenience score components (never override media correctness) */
  peerScore: number;
  decision: "selected" | "rejected" | "pending";
  reason: string | null;
  capturedAt: string;
}

/** slskd capabilities Mediarr discovered (never faked — absent features are reported, not assumed). */
export interface SlskdCapabilities {
  reachable: boolean;
  version: string | null;
  supportsSearch: boolean;
  supportsDownloads: boolean;
  supportsTransferProgress: boolean;
  supportsCancel: boolean;
}
