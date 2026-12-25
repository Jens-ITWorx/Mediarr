/**
 * Plain-language text for a download failure reason. Attention used to show only the internal code
 * ("proven_absent_by_external_id"); the code stays in brackets so support and logs still match.
 */
const TEXT: Record<string, string> = {
  transport_failure: "Mediarr could not reach the download client.",
  client_unavailable: "The download client is unavailable.",
  external_completion_unverified: "The download client reports the download as finished, but Mediarr cannot confirm the files.",
  client_job_missing: "The download client no longer has this download; it was removed outside Mediarr.",
  stalled: "The download made no progress for too long.",
  client_reported_failure: "The download client reported an error for this download.",
  intent_unconfirmed: "Mediarr started sending this download, but the client never confirmed it and it is not there.",
  proven_absent_by_external_id: "The download is not in the download client (checked by its hash), so it is safe to search again.",
  deluge_url_fetch_rate_limited: "Deluge could not fetch the torrent file because the indexer limited the requests; the download never started.",
  dispatch_unknown_unprovable_absence: "Mediarr cannot tell whether the download client received this download, so it will not guess.",
  dispatching_crash_unprovable_absence: "Mediarr stopped while sending this download, so it cannot tell whether the client received it.",
  awaiting_external_completion: "Waiting for the download client to finish.",
  target_containment: "The finished download points outside the allowed folders, so Mediarr did not import it.",
  download_failed: "The download failed.",
};

export function downloadFailureText(reason: string): string {
  const text = TEXT[reason];
  return text ? `${text} (${reason})` : reason;
}
