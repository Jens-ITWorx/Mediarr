import {
  createSlskdBatchStart,
  SlskdError,
  AUDIO_EXT,
  type SlskdBatchStart,
  type SlskdClient,
  type SlskdTransfer,
} from "./client.js";
import type { PeerCandidate } from "./types.js";

/**
 * DownloadExecutor over slskd. Mediarr owns the decision; slskd owns the transfer. We enqueue the
 * winning candidate's AUDIO files, then poll the peer's transfers for progress/completion. A peer
 * that disappears between decision and transfer is a NORMAL acquisition failure (reported, not a
 * crash) — the caller records it against peer history and lets Hunt pick the next candidate; we
 * never endlessly retry the same peer.
 */

export type TransferState = "queued" | "in-progress" | "completed" | "errored" | "peer-offline";

export interface TransferStatus {
  state: TransferState;
  bytesTransferred: number;
  totalBytes: number;
  speed: number | null;
  completedFiles: string[]; // remote filenames that finished
  error: string | null;
}

export class SlskdDownloadExecutor {
  constructor(private readonly client: SlskdClient) {}

  prepare(): SlskdBatchStart {
    return createSlskdBatchStart();
  }

  /** Enqueues the audio files of a candidate. Returns the files handed to slskd. */
  async start(
    candidate: PeerCandidate,
    prepared = this.prepare(),
    beforeEnqueue?: () => Promise<void>
  ): Promise<{
    username: string;
    files: { filename: string; size: number }[];
    batchId: string;
    destination: string;
  }> {
    const files = candidate.files
      .filter((f) => f.extension && AUDIO_EXT.has(f.extension))
      .map((f) => ({ filename: f.filename, size: f.sizeBytes }));
    if (files.length === 0)
      throw new SlskdError("candidate has no audio files to download", "protocol");
    const batch = await this.client.enqueue(candidate.username, files, prepared, beforeEnqueue);
    return { username: candidate.username, files, ...batch };
  }

  /** Polls the transfer status for a candidate's downloads. Never throws for a gone peer. */
  async poll(
    candidate: PeerCandidate,
    batchId: string,
    beforeRequest?: () => Promise<void>
  ): Promise<TransferStatus> {
    let transfers: SlskdTransfer[];
    try {
      transfers = (await this.client.batch(batchId, beforeRequest)).transfers ?? [];
    } catch (err) {
      if (err instanceof SlskdError) {
        return {
          state: "peer-offline",
          bytesTransferred: 0,
          totalBytes: candidate.totalSizeBytes,
          speed: null,
          completedFiles: [],
          error: err.message,
        };
      }
      throw err;
    }
    const ours = transfers.filter((t) => candidate.files.some((f) => f.filename === t.filename));
    if (ours.length === 0) {
      return {
        state: "peer-offline",
        bytesTransferred: 0,
        totalBytes: candidate.totalSizeBytes,
        speed: null,
        completedFiles: [],
        error: "no matching transfers (peer may be offline)",
      };
    }
    const bytesTransferred = ours.reduce((n, t) => n + (t.bytesTransferred ?? 0), 0);
    const totalBytes = ours.reduce((n, t) => n + (t.size ?? 0), 0);
    const speed = ours.reduce((n, t) => n + (t.averageSpeed ?? 0), 0) || null;
    const errored = ours.filter((t) => /error/i.test(t.state));
    const completed = ours.filter((t) => /completed.*succeed/i.test(t.state));
    const completedFiles = completed.map((t) => t.filename);

    let state: TransferState;
    if (errored.length > 0 && completed.length === 0) state = "errored";
    else if (completed.length === ours.length) state = "completed";
    else if (bytesTransferred > 0) state = "in-progress";
    else state = "queued";

    return {
      state,
      bytesTransferred,
      totalBytes,
      speed,
      completedFiles,
      error: errored.length > 0 ? `${errored.length} file(s) errored` : null,
    };
  }

  async cancel(
    candidate: PeerCandidate,
    transferId: string,
    beforeRequest?: () => Promise<void>
  ): Promise<void> {
    await this.client.cancel(candidate.username, transferId, beforeRequest);
  }
}
