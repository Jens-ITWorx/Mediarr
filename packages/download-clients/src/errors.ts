/**
 * Dispatch-outcome errors (C2/B4). The critical distinction for external acquisition safety is
 * whether a failed `add()` PROVES the client did nothing, or leaves the outcome UNKNOWN:
 *
 *  - a transport exception (timeout, connection reset, lost response) does NOT prove absence of a
 *    side effect — the client may have accepted the torrent/NZB and the response was lost. The caller
 *    must treat this as `dispatch_unknown` and reconcile, never as terminal failure.
 *  - a `DownloadDispatchRejected` is thrown ONLY when the client definitively REJECTED the request
 *    (it responded, parsed the request, and refused). Only this may become an immediate terminal
 *    failure, because it proves no download was created.
 *
 * Adapters throw `DownloadDispatchRejected` exclusively for proven rejections; every other throw is
 * an unknown outcome by default.
 */
export class DownloadDispatchRejected extends Error {
  readonly rejected = true as const;
  constructor(message: string, readonly stage?: "provider-fetch") {
    super(message);
    this.name = "DownloadDispatchRejected";
  }
}

/** True when the error proves the client rejected the request (no side effect). */
export function isDispatchRejection(err: unknown): err is DownloadDispatchRejected {
  return err instanceof DownloadDispatchRejected || (typeof err === "object" && err !== null && (err as { rejected?: unknown }).rejected === true);
}
